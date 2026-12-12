// 复核领取、补正与撤回的本地数据层。
// 只读写 localStorage 里各轮试测已经记录的请求时序，不触发任何额外下载。
export const TRIALS_KEY = 'bundle-audit-desk:chunk-trials';
export const RECEIPTS_KEY = 'bundle-audit-desk:chunk-trial-receipts';
export const CLAIMS_KEY = 'bundle-audit-desk:chunk-trial-claims';

export function readRecords(key) {
  try {
    const records = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(records) ? records : [];
  } catch {
    return [];
  }
}

function writeRecords(key, records) {
  localStorage.setItem(key, JSON.stringify(records));
}

export const readRuns = () => readRecords(TRIALS_KEY);
export const readClaims = () => readRecords(CLAIMS_KEY);
export const readReceipts = () => readRecords(RECEIPTS_KEY);
export const saveRuns = runs => writeRecords(TRIALS_KEY, runs);
export const saveReceipts = receipts => writeRecords(RECEIPTS_KEY, receipts);

// 有效传输 = 该轮已记录且未被撤回的请求；被撤回的条目保留在记录里供核对先前读数。
export function activeResources(run) {
  return (run.resources ?? []).filter(entry => !entry.withdrawn);
}

export function effectiveTransferBytes(run) {
  return activeResources(run).reduce((sum, entry) => sum + entry.transferBytes, 0);
}

export function listRecordedResources(runs) {
  const urls = new Set();
  for (const run of runs) {
    for (const entry of activeResources(run)) urls.add(entry.url);
  }
  return [...urls].sort();
}

// 按一条实际资源传输定位原试测。
// includes：该轮记录过这条传输；only：该轮记录的有效传输只有这一条。
// 只复用了缓存而没有实际传输的轮次不会被登记成该资源的传输轮次。
export function locateRuns(runs, url, mode) {
  return runs.flatMap(run => {
    const active = activeResources(run);
    const matched = active.filter(entry => entry.url === url);
    if (mode === 'only') {
      return active.length > 0 && matched.length === active.length ? [{ run, matched }] : [];
    }
    return matched.length > 0 ? [{ run, matched }] : [];
  });
}

// 领取复核：把该轮当前有效读数完整快照进领取单，之后补正、撤回都不改写这份读数。
export function claimRun(runId, basisResource, matchedVia) {
  const runs = readRuns();
  const run = runs.find(item => item.id === runId);
  if (!run) throw new Error('找不到该轮试测记录');
  if (!activeResources(run).some(entry => entry.url === basisResource)) {
    throw new Error('该轮试测没有这条有效传输，不能据此领取复核');
  }
  const now = new Date().toISOString();
  const claim = {
    id: crypto.randomUUID(),
    runId,
    recipe: run.recipe,
    variant: run.variant,
    basisResource,
    matchedVia,
    snapshot: { transferBytes: effectiveTransferBytes(run), resources: activeResources(run) },
    status: 'open',
    createdAt: now,
    updatedAt: now,
  };
  writeRecords(CLAIMS_KEY, [...readClaims(), claim]);
  return claim;
}

// 根据迟到的真实请求补正一轮记录：只追加请求并重算有效总量，历史条目保留。
export function correctRun(runId, request, note) {
  const runs = readRuns();
  const run = runs.find(item => item.id === runId);
  if (!run) throw new Error('找不到该轮试测记录');
  run.resources = [...(run.resources ?? []), request];
  run.transferBytes = effectiveTransferBytes(run);
  run.corrections = [
    ...(run.corrections ?? []),
    { id: crypto.randomUUID(), at: new Date().toISOString(), note, request, transferBytes: run.transferBytes },
  ];
  saveRuns(runs);
  return run;
}

// 撤回一条传输依据：条目保留在记录里并标记实际归属轮次；
// 凭这条依据领取且尚未签发的领取单失去出件资格，须重新核准。
export function withdrawResource(runId, url, actualRunId, note) {
  const runs = readRuns();
  const run = runs.find(item => item.id === runId);
  if (!run) throw new Error('找不到该轮试测记录');
  if (actualRunId === runId) throw new Error('实际归属不能仍是本轮试测');
  if (!runs.some(item => item.id === actualRunId)) throw new Error('找不到实际归属的试测轮次');
  const entry = (run.resources ?? []).find(item => item.url === url && !item.withdrawn);
  if (!entry) throw new Error('该轮试测没有这条有效传输，或依据已被撤回');
  entry.withdrawn = true;
  entry.withdrawnAt = new Date().toISOString();
  entry.actualRunId = actualRunId;
  entry.note = note || '该响应实际属于另一次试测';
  run.transferBytes = effectiveTransferBytes(run);
  saveRuns(runs);
  const claims = readClaims();
  let touched = false;
  for (const claim of claims) {
    if (claim.runId === runId && claim.basisResource === url && (claim.status === 'open' || claim.status === 'pending')) {
      claim.basisRevoked = true;
      claim.updatedAt = new Date().toISOString();
      touched = true;
    }
  }
  if (touched) writeRecords(CLAIMS_KEY, claims);
  return run;
}

// 领取单视图：当时采用的读数（快照）与当前有效读数并列，供领取页和下载件核对。
export function claimView(claim, runs = readRuns(), receipts = readReceipts()) {
  const run = runs.find(item => item.id === claim.runId);
  const current = run
    ? { transferBytes: effectiveTransferBytes(run), resources: activeResources(run) }
    : { transferBytes: 0, resources: [] };
  const withdrawnEntry = run
    ? (run.resources ?? []).find(item => item.url === claim.basisResource && item.withdrawn)
    : undefined;
  const basisActive = current.resources.some(entry => entry.url === claim.basisResource);
  const basisWithdrawn = Boolean(withdrawnEntry) && !basisActive;
  const corrected = Boolean(run)
    && JSON.stringify(current.resources) !== JSON.stringify(claim.snapshot.resources);
  const basisRevoked = Boolean(claim.basisRevoked);
  return {
    claim,
    run,
    current,
    corrected,
    basisActive,
    basisWithdrawn,
    basisRevoked,
    correctRunId: basisWithdrawn ? withdrawnEntry.actualRunId : undefined,
    issuable: claim.status === 'open' && Boolean(run) && !basisWithdrawn && !basisRevoked,
    canReapprove: (claim.status === 'pending' || (claim.status === 'open' && basisRevoked)) && basisActive,
    receipt: receipts.find(item => item.claimId === claim.id),
  };
}

// 签发回执：一份签发只采用一份完整读数（领取时快照），不把两次读数混在同一份签发中。
// 记录已补正时必须显式确认按完整原读数签发；依据被撤回的领取一律不能出件。
export function issueClaimReceipt(claimId, { budgetBytes, useOriginalReadings = false }) {
  const claims = readClaims();
  const claim = claims.find(item => item.id === claimId);
  if (!claim) throw new Error('找不到这笔领取记录');
  if (claim.status !== 'open') throw new Error('这笔领取当前不在可签发状态');
  const view = claimView(claim);
  if (!view.run) throw new Error('原试测记录已不可用');
  if (view.basisWithdrawn) throw new Error('领取依据已被撤回，不能凭撤回的依据出件');
  if (view.basisRevoked) throw new Error('领取依据曾被撤回，需等本轮补齐合格请求并重新核准后才能出件');
  if (view.corrected && !useOriginalReadings) {
    throw new Error('该轮记录已补正：请确认按完整原读数签发，或先转为待重新核准');
  }
  if (!Number.isFinite(budgetBytes) || budgetBytes < 0) throw new Error('请输入非负的传输预算');
  const readings = claim.snapshot;
  const receipt = {
    id: crypto.randomUUID(),
    runId: claim.runId,
    recipe: claim.recipe,
    variant: claim.variant,
    transferBytes: readings.transferBytes,
    budgetBytes,
    verdict: readings.transferBytes <= budgetBytes ? '通过' : '超限',
    result: view.run.rows,
    claimId: claim.id,
    basisResource: claim.basisResource,
    readings,
    issuedAt: new Date().toISOString(),
  };
  saveReceipts([...readReceipts(), receipt]);
  claim.status = 'issued';
  claim.receiptId = receipt.id;
  claim.updatedAt = new Date().toISOString();
  writeRecords(CLAIMS_KEY, claims);
  return receipt;
}

export function convertClaimToPending(claimId, note = '记录有变化，等待重新核准') {
  const claims = readClaims();
  const claim = claims.find(item => item.id === claimId);
  if (!claim) throw new Error('找不到这笔领取记录');
  if (claim.status !== 'open') throw new Error('只有待签发的领取可以转为待重新核准');
  claim.status = 'pending';
  claim.note = note;
  claim.updatedAt = new Date().toISOString();
  writeRecords(CLAIMS_KEY, claims);
  return claim;
}

// 重新核准：本轮补齐合格请求后，把领取读数刷新为当前有效读数并回到待签发。
export function reapproveClaim(claimId) {
  const claims = readClaims();
  const claim = claims.find(item => item.id === claimId);
  if (!claim) throw new Error('找不到这笔领取记录');
  const view = claimView(claim);
  if (!view.run) throw new Error('原试测记录已不可用');
  if (claim.status !== 'pending' && !(claim.status === 'open' && view.basisRevoked)) {
    throw new Error('这笔领取不在待重新核准状态');
  }
  if (!view.basisActive) throw new Error('本轮还没有补齐合格的依据请求，暂不能重新核准');
  claim.snapshot = view.current;
  claim.basisRevoked = false;
  claim.status = 'open';
  claim.updatedAt = new Date().toISOString();
  writeRecords(CLAIMS_KEY, claims);
  return claim;
}

export function closeClaim(claimId, reason) {
  const claims = readClaims();
  const claim = claims.find(item => item.id === claimId);
  if (!claim) throw new Error('找不到这笔领取记录');
  if (claim.status !== 'open' && claim.status !== 'pending') throw new Error('这笔领取已经结束');
  claim.status = 'closed';
  claim.closeReason = reason;
  claim.updatedAt = new Date().toISOString();
  writeRecords(CLAIMS_KEY, claims);
  return claim;
}
