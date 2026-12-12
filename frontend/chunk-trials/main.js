import { recipeLabels, recipes } from './recipes.js';
import {
  activeResources,
  claimRun,
  claimView,
  closeClaim,
  convertClaimToPending,
  correctRun,
  effectiveTransferBytes,
  issueClaimReceipt,
  listRecordedResources,
  locateRuns,
  readClaims,
  readReceipts,
  readRuns,
  reapproveClaim,
  saveReceipts,
  saveRuns,
  withdrawResource,
} from './claims-store.js';

const trialForm = document.querySelector('#trial');
const acceptanceForm = document.querySelector('#acceptance');
const runSelect = acceptanceForm.elements.run;
const status = document.querySelector('#trial-status');
const trialResult = document.querySelector('#trial-result');
const acceptanceStatus = document.querySelector('#acceptance-status');
const exportButton = document.querySelector('#export');
const receiptList = document.querySelector('#receipt-list');
const locateForm = document.querySelector('#locate');
const locateStatus = document.querySelector('#locate-status');
const locateResult = document.querySelector('#locate-result');
const claimBudget = document.querySelector('#claim-budget');
const claimList = document.querySelector('#claim-list');
const claimsStatus = document.querySelector('#claims-status');
const correctForm = document.querySelector('#correct');
const correctStatus = document.querySelector('#correct-status');
const withdrawForm = document.querySelector('#withdraw');
const withdrawStatus = document.querySelector('#withdraw-status');
let receipt;

const variantLabel = variant => (variant === 'detail' ? '完整复核' : '交互首开');
const matchedViaLabels = { includes: '包含该传输', only: '只含该传输' };
const claimStatusLabels = { open: '待签发', pending: '待重新核准', issued: '已签发', closed: '已结束' };

function runLabel(run) {
  const marks = [
    run.corrections?.length ? '已补正' : '',
    (run.resources ?? []).some(entry => entry.withdrawn) ? '含撤回依据' : '',
  ].filter(Boolean);
  return [`${recipeLabels[run.recipe]} · ${variantLabel(run.variant)} · ${run.transferBytes} B`, ...marks].join(' · ');
}

function resourceLine(entry) {
  return `${entry.url} · ${entry.start}–${entry.finish} ms · ${entry.transferBytes} B${entry.withdrawn ? '（已撤回）' : ''}`;
}

function guard(output, action) {
  try {
    action();
  } catch (error) {
    output.textContent = error.message;
  }
}

function downloadJson(name, data) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {
    type: 'application/json',
  }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function showRows(rows) {
  const list = document.createElement('ul');
  for (const row of rows) {
    const item = document.createElement('li');
    item.textContent = row;
    list.append(item);
  }
  trialResult.replaceChildren(list);
}

function fillRunSelect(select, runs, exclude) {
  const current = select.value;
  const options = runs.filter(run => run.id !== exclude).map(run => new Option(runLabel(run), run.id));
  select.replaceChildren(...options);
  if (runs.some(run => run.id === current && run.id !== exclude)) select.value = current;
}

function refreshWithdrawSelects(runs) {
  const runId = withdrawForm.elements.run.value;
  const run = runs.find(item => item.id === runId);
  const entries = run ? activeResources(run) : [];
  const resourceSelect = withdrawForm.elements.resource;
  const currentResource = resourceSelect.value;
  resourceSelect.replaceChildren(...entries.map(entry => new Option(`${entry.url} · ${entry.transferBytes} B`, entry.url)));
  if (entries.some(entry => entry.url === currentResource)) resourceSelect.value = currentResource;
  fillRunSelect(withdrawForm.elements.actualRun, runs, runId || undefined);
}

function refreshRuns() {
  const runs = readRuns();
  fillRunSelect(runSelect, runs);
  fillRunSelect(correctForm.elements.run, runs);
  fillRunSelect(withdrawForm.elements.run, runs);
  refreshWithdrawSelects(runs);
  const resourceSelect = locateForm.elements.resource;
  const currentResource = resourceSelect.value;
  const urls = listRecordedResources(runs);
  resourceSelect.replaceChildren(...urls.map(url => new Option(url, url)));
  if (urls.includes(currentResource)) resourceSelect.value = currentResource;
}

trialForm.addEventListener('submit', async event => {
  event.preventDefault();
  const fields = new FormData(trialForm);
  const recipe = fields.get('recipe');
  const variant = fields.get('variant');
  const button = trialForm.querySelector('button');
  if (!Object.hasOwn(recipes, recipe)) return;
  button.disabled = true;
  status.textContent = '正在办理试测';
  try {
    const start = performance.now();
    const rows = await recipes[recipe](variant);
    const resources = performance.getEntriesByType('resource')
      .filter(entry => entry.startTime >= start && entry.name.startsWith(location.origin + '/'))
      .map(entry => ({
        url: new URL(entry.name).pathname,
        start: Math.round(entry.startTime - start),
        finish: Math.round(entry.responseEnd - start),
        transferBytes: entry.transferSize,
        encodedBytes: entry.encodedBodySize,
      }));
    const transferBytes = resources.reduce((sum, resource) => sum + resource.transferBytes, 0);
    const id = crypto.randomUUID();
    const run = { id, recipe, variant, rows, resources, transferBytes };
    saveRuns([...readRuns(), run]);
    showRows(rows);
    status.textContent = `已完成 ${rows.length} 项，浏览器传输 ${transferBytes} B`;
    refreshRuns();
    runSelect.value = id;
  } catch {
    status.textContent = '本次试测未完成，可以重新进入页面再试';
  } finally {
    button.disabled = false;
  }
});

// 按实际资源定位原试测：只读取各轮已经记录的请求时序，不触发额外语言下载。
locateForm.addEventListener('submit', event => {
  event.preventDefault();
  const url = locateForm.elements.resource.value;
  const mode = locateForm.elements.mode.value;
  if (!url) {
    locateStatus.textContent = '先完成一轮试测，再按实际资源定位';
    locateResult.replaceChildren();
    return;
  }
  const matches = locateRuns(readRuns(), url, mode);
  locateStatus.textContent = matches.length
    ? `定位到 ${matches.length} 轮试测（只读取各轮已记录的请求时序）`
    : '没有试测轮次记录过这条实际传输';
  locateResult.replaceChildren(...matches.map(({ run, matched }) => {
    const block = document.createElement('div');
    block.className = 'locate-run';
    const title = document.createElement('strong');
    title.textContent = runLabel(run);
    const matchedLine = document.createElement('p');
    matchedLine.textContent = `匹配传输：${matched.map(resourceLine).join('；')}`;
    const timing = document.createElement('ul');
    for (const entry of run.resources ?? []) {
      const item = document.createElement('li');
      item.textContent = resourceLine(entry);
      if (entry.withdrawn) item.className = 'withdrawn';
      timing.append(item);
    }
    const claimButton = document.createElement('button');
    claimButton.type = 'button';
    claimButton.textContent = '领取复核';
    claimButton.addEventListener('click', () => guard(claimsStatus, () => {
      claimRun(run.id, url, mode);
      renderClaims();
      claimsStatus.textContent = `已领取 ${runLabel(run)}，可以在回执复核领取区办理`;
    }));
    block.append(title, matchedLine, timing, claimButton);
    return block;
  }));
});

function claimHint(view, runs) {
  const { claim } = view;
  if (claim.status === 'issued') return '已签发，回执与下载件以签发时读数为准';
  if (claim.status === 'closed') return claim.closeReason ?? '已结束';
  if (view.basisWithdrawn) {
    const target = runs.find(run => run.id === view.correctRunId);
    return `依据已撤回，不能凭撤回的依据出件；实际应使用：${target ? runLabel(target) : '另一轮试测'}`;
  }
  if (view.basisRevoked) {
    return view.basisActive
      ? '依据曾撤回：本轮已补齐合格请求，重新核准后可签发'
      : '依据曾撤回：待本轮补齐合格请求后重新核准';
  }
  if (claim.status === 'pending') {
    return view.basisActive ? '本轮已有合格请求，可重新核准' : '待本轮补齐合格请求后重新核准';
  }
  if (view.corrected) return '记录已补正：可按完整原读数签发，或转为待重新核准';
  return '可签发';
}

function claimStanding(view, runs) {
  const { claim } = view;
  const correctRun = view.correctRunId ? runs.find(run => run.id === view.correctRunId) : undefined;
  return {
    id: claim.id,
    runId: claim.runId,
    recipe: claim.recipe,
    variant: claim.variant,
    basisResource: claim.basisResource,
    matchedVia: claim.matchedVia,
    status: claim.status,
    statusLabel: claimStatusLabels[claim.status],
    snapshot: claim.snapshot,
    current: view.current,
    corrected: view.corrected,
    basisWithdrawn: view.basisWithdrawn,
    issuable: view.issuable,
    correctRunId: view.correctRunId,
    correctRun: correctRun && {
      id: correctRun.id,
      recipe: correctRun.recipe,
      variant: correctRun.variant,
      transferBytes: correctRun.transferBytes,
    },
    receiptId: claim.receiptId,
    hint: claimHint(view, runs),
    generatedAt: new Date().toISOString(),
  };
}

function renderClaimItem(view, runs) {
  const { claim } = view;
  const item = document.createElement('li');
  item.className = 'claim';
  const title = document.createElement('strong');
  title.textContent = `${recipeLabels[claim.recipe]} · ${variantLabel(claim.variant)} · 依据 ${claim.basisResource} · ${matchedViaLabels[claim.matchedVia] ?? claim.matchedVia}`;
  const snapshot = document.createElement('p');
  snapshot.className = 'muted';
  snapshot.textContent = `当时读数：${claim.snapshot.transferBytes} B · ${claim.snapshot.resources.length} 条传输`;
  const snapshotList = document.createElement('ul');
  for (const entry of claim.snapshot.resources) {
    const row = document.createElement('li');
    row.textContent = resourceLine(entry);
    snapshotList.append(row);
  }
  item.append(title, snapshot, snapshotList);
  if (view.corrected || view.basisWithdrawn) {
    const current = document.createElement('p');
    current.className = 'muted';
    current.textContent = `当前读数：${view.current.transferBytes} B · ${view.current.resources.length} 条有效传输（${view.current.resources.map(entry => entry.url).join('、') || '无'}）`;
    item.append(current);
  }
  const state = document.createElement('p');
  state.textContent = `状态：${claimStatusLabels[claim.status]} · ${claimHint(view, runs)}`;
  const actions = document.createElement('p');
  actions.className = 'actions';
  const refresh = message => {
    renderClaims();
    renderReceipts();
    refreshRuns();
    if (message) claimsStatus.textContent = message;
  };
  const addAction = (label, handler, secondary = false) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    if (secondary) button.className = 'secondary';
    button.addEventListener('click', handler);
    actions.append(button);
  };
  if (claim.status === 'open') {
    if (view.issuable) {
      addAction(view.corrected ? '按原读数签发' : '签发回执', () => guard(claimsStatus, () => {
        receipt = issueClaimReceipt(claim.id, {
          budgetBytes: Number(claimBudget.value),
          useOriginalReadings: view.corrected,
        });
        exportButton.disabled = false;
        refresh(`已签发：${receipt.verdict} · ${receipt.transferBytes} / ${receipt.budgetBytes} B（采用领取时读数）`);
      }));
    }
    if (view.canReapprove) {
      addAction('重新核准', () => guard(claimsStatus, () => {
        reapproveClaim(claim.id);
        refresh('已按本轮合格请求重新核准，可以签发');
      }));
    }
    addAction('转为待重新核准', () => guard(claimsStatus, () => {
      convertClaimToPending(claim.id, view.basisWithdrawn || view.basisRevoked ? '依据已撤回，等本轮补齐合格请求' : '记录有变化，等待重新核准');
      refresh('已转为待重新核准');
    }), true);
    addAction('结束领取', () => guard(claimsStatus, () => {
      closeClaim(claim.id, view.basisWithdrawn || view.basisRevoked ? '依据已撤回，改从正确的试测重新领取' : '复核人结束领取');
      refresh('已结束这笔领取');
    }), true);
  }
  if (claim.status === 'pending') {
    if (view.canReapprove) {
      addAction('重新核准', () => guard(claimsStatus, () => {
        reapproveClaim(claim.id);
        refresh('已按本轮合格请求重新核准，可以签发');
      }));
    }
    addAction('结束领取', () => guard(claimsStatus, () => {
      closeClaim(claim.id, '复核人结束领取');
      refresh('已结束这笔领取');
    }), true);
  }
  if (claim.status === 'issued' && view.receipt) {
    addAction('下载回执', () => downloadJson(`chunk-trial-${view.receipt.id}.json`, view.receipt));
  }
  addAction('下载领取凭据', () => downloadJson(`chunk-trial-claim-${claim.id}.json`, claimStanding(view, runs)), true);
  item.append(state, actions);
  return item;
}

function renderClaims() {
  const runs = readRuns();
  const receipts = readReceipts();
  const claims = readClaims().slice().reverse();
  claimList.replaceChildren(...claims.map(claim => renderClaimItem(claimView(claim, runs, receipts), runs)));
}

// 补正：值班员根据迟到的真实请求补正一轮记录，已在办理的领取保留当时读数。
correctForm.addEventListener('submit', event => {
  event.preventDefault();
  guard(correctStatus, () => {
    const fields = correctForm.elements;
    const request = {
      url: fields.url.value.trim(),
      start: Number(fields.start.value),
      finish: Number(fields.finish.value),
      transferBytes: Number(fields.transferBytes.value),
      encodedBytes: Number(fields.encodedBytes.value),
    };
    if (!request.url) throw new Error('请填写资源路径');
    if (![request.start, request.finish, request.transferBytes, request.encodedBytes].every(Number.isFinite)) {
      throw new Error('请填写完整的请求读数');
    }
    if (request.finish < request.start) throw new Error('结束时刻不能早于开始时刻');
    const run = correctRun(fields.run.value, request, fields.note.value.trim() || '迟到的真实请求补正');
    correctStatus.textContent = `已补正：${runLabel(run)}，现有 ${activeResources(run).length} 条有效传输`;
    refreshRuns();
    renderClaims();
  });
});

// 撤回：经办确认一条传输实际属于另一次试测后撤回依据，未签发的领取不能凭它出件。
withdrawForm.addEventListener('submit', event => {
  event.preventDefault();
  guard(withdrawStatus, () => {
    const fields = withdrawForm.elements;
    const run = withdrawResource(fields.run.value, fields.resource.value, fields.actualRun.value, fields.note.value.trim());
    withdrawStatus.textContent = `已撤回该传输依据：${runLabel(run)}，剩余有效传输 ${activeResources(run).length} 条`;
    refreshRuns();
    renderClaims();
  });
});

withdrawForm.elements.run.addEventListener('change', () => refreshWithdrawSelects(readRuns()));

acceptanceForm.addEventListener('submit', event => {
  event.preventDefault();
  const run = readRuns().find(item => item.id === runSelect.value);
  if (!run) return;
  const limit = Number(acceptanceForm.elements.limit.value);
  receipt = {
    id: crypto.randomUUID(),
    runId: run.id,
    recipe: run.recipe,
    variant: run.variant,
    transferBytes: run.transferBytes,
    budgetBytes: limit,
    verdict: run.transferBytes <= limit ? '通过' : '超限',
    result: run.rows,
    readings: { transferBytes: effectiveTransferBytes(run), resources: activeResources(run) },
    issuedAt: new Date().toISOString(),
  };
  saveReceipts([...readReceipts(), receipt]);
  acceptanceStatus.textContent = `${receipt.verdict} · ${receipt.transferBytes} / ${limit} B`;
  exportButton.disabled = false;
  renderReceipts();
});

exportButton.addEventListener('click', () => {
  downloadJson(`chunk-trial-${receipt.id}.json`, receipt);
});

function renderReceipts() {
  const receipts = readReceipts().slice().reverse();
  receiptList.replaceChildren(...receipts.map(item => {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = `${recipeLabels[item.recipe] ?? item.recipe} · ${variantLabel(item.variant)} · ${item.transferBytes} / ${item.budgetBytes} B · ${item.verdict} · ${item.claimId ? '领取复核签发' : '直接签发'}`;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '下载回执';
    button.className = 'secondary';
    button.addEventListener('click', () => downloadJson(`chunk-trial-${item.id}.json`, item));
    li.append(label, ' ', button);
    return li;
  }));
}

refreshRuns();
renderClaims();
renderReceipts();
