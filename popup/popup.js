const SETTINGS_KEY = 'smz_user_settings_v1';
const popupVersionEl = document.getElementById('popupVersion');
if (popupVersionEl && typeof chrome.runtime.getManifest === 'function') {
  popupVersionEl.textContent = `v${chrome.runtime.getManifest().version}`;
}
const DEFAULT_SETTINGS = Object.freeze({
  includeImages: true,
  includeVideos: true,
  splitMode: 'auto',
  downloadLimit: '5',
  collectionMode: 'manual',
  xSplitMedia: true,
  popupDirectDirectory: true
});

const RESERVED = new Set([
  'home','explore','search','notifications','messages','i','settings','compose','login','logout','signup','tos','privacy','jobs','intent','share','hashtag','account','download','about'
]);

const els = {
  optionsBtn: document.getElementById('optionsBtn'),
  targetHandle: document.getElementById('targetHandle'),
  targetHint: document.getElementById('targetHint'),
  collectionModeRow: document.getElementById('collectionModeRow'),
  collectBtn: document.getElementById('collectBtn'),
  stopCollectBtn: document.getElementById('stopCollectBtn'),
  statusPanel: document.getElementById('statusPanel'),
  statusTitle: document.getElementById('statusTitle'),
  statusDetail: document.getElementById('statusDetail'),
  statusPercent: document.getElementById('statusPercent'),
  progressTrack: document.getElementById('progressTrack'),
  progressBar: document.getElementById('progressBar'),
  resumeRow: document.getElementById('resumeRow'),
  restartBtn: document.getElementById('restartBtn'),
  newOnlyBtn: document.getElementById('newOnlyBtn'),
  rescanBtn: document.getElementById('rescanBtn'),
  confirmRow: document.getElementById('confirmRow'),
  confirmCancelBtn: document.getElementById('confirmCancelBtn'),
  confirmActionBtn: document.getElementById('confirmActionBtn'),
  imageCount: document.getElementById('imageCount'),
  videoCount: document.getElementById('videoCount'),
  includeImages: document.getElementById('includeImages'),
  includeVideos: document.getElementById('includeVideos'),
  zipBtn: document.getElementById('zipBtn'),
  stopZipBtn: document.getElementById('stopZipBtn'),
  mediaHint: document.getElementById('mediaHint'),
  notice: document.getElementById('notice')
};

let activeTab = null;
let target = null;
let state = null;
let pollTimer = null;
let settingsReady = false;
let xUiSettings = { xSplitMedia: true, popupDirectDirectory: true };
let pendingConfirmation = null;
let preferredCollectionMode = 'manual';
let manualFinishBusy = false;
let manualFinishFeedback = '';
let noticeUntil = 0;
let statusFeedback = null;
let archiveStopPending = false;
let archiveStartPending = false;
let collectionViewRevision = 0;
let refreshRequestId = 0;

function getCurrentSettings() {
  return {
    includeImages: !!els.includeImages.checked,
    includeVideos: !!els.includeVideos.checked,
    splitMode: document.querySelector('input[name="split"]:checked')?.value || DEFAULT_SETTINGS.splitMode,
    downloadLimit: document.querySelector('input[name="downloadLimit"]:checked')?.value || DEFAULT_SETTINGS.downloadLimit,
    collectionMode: preferredCollectionMode,
    ...xUiSettings
  };
}

function applySettings(settings) {
  const value = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  preferredCollectionMode = value.collectionMode === 'manual' ? 'manual' : 'auto';
  xUiSettings = { xSplitMedia: value.xSplitMedia !== false, popupDirectDirectory: value.popupDirectDirectory !== false };
  els.includeImages.checked = value.includeImages !== false;
  els.includeVideos.checked = value.includeVideos !== false;

  const split = ['auto','500mb','1gb','500files'].includes(value.splitMode) ? value.splitMode : DEFAULT_SETTINGS.splitMode;
  const splitInput = document.querySelector(`input[name="split"][value="${split}"]`);
  if (splitInput) splitInput.checked = true;

  const downloadLimit = value.downloadLimit === 'all' ? 'all' : '5';
  const limitInput = document.querySelector(`input[name="downloadLimit"][value="${downloadLimit}"]`);
  if (limitInput) limitInput.checked = true;
}

async function loadSettings() {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  applySettings(result?.[SETTINGS_KEY]);
  settingsReady = true;
}

async function saveSettings() {
  if (!settingsReady) return;
  await chrome.storage.local.set({ [SETTINGS_KEY]: getCurrentSettings() });
}

function parseTarget(urlString) {
  try {
    const url = new URL(urlString);
    const host = url.hostname.toLowerCase();
    const parts = url.pathname.split('/').filter(Boolean);
    if (['bsky.app','www.bsky.app'].includes(host)) {
      if (parts[0] !== 'profile') return null;
      const actor = decodeURIComponent(parts[1] || '').replace(/^@/, '').toLowerCase();
      if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(actor) &&
          !/^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.:%_-]+)$/i.test(actor)) return null;
      return { platform:'bluesky', handle:actor, apiReady:false, pds:null };
    }
    if (['threads.com','www.threads.com','threads.net','www.threads.net'].includes(host)) {
      const handle = decodeURIComponent(parts[0] || '').replace(/^@/, '').toLowerCase();
      if (!/^[a-z0-9_](?:[a-z0-9._]{0,28}[a-z0-9_])?$/.test(handle) || handle.includes('..')) return null;
      return { platform:'threads', handle, apiReady:false };
    }
    if (!['x.com','www.x.com','twitter.com','www.twitter.com'].includes(host)) return null;
    const handle = parts[0]?.replace(/^@/, '');
    if (!handle || RESERVED.has(handle.toLowerCase())) return null;
    return { platform:'x', handle };
  } catch { return null; }
}

function fmtCount(value) { return Number(value || 0).toLocaleString('ja-JP'); }
function cumulativeCountsForState(value) {
  if (!value?.counts) return null;
  const current = {
    images: Number(value.counts.images || 0),
    videos: Number(value.counts.videos || 0),
    total: Number(value.counts.total || 0)
  };
  if (!value.deltaMode) return current;
  const base = value.deltaBaselineCounts;
  if (!base || !Number.isFinite(Number(base.total))) return null;
  // Boundary-missing items are only candidates. Do not present them as confirmed
  // cumulative media until the previous snapshot boundary has been verified.
  if (value.pauseReason === 'delta_boundary_missing' && value.deltaVerified !== true) {
    return { images:Number(base.images || 0), videos:Number(base.videos || 0), total:Number(base.total || 0) };
  }
  return {
    images: Number(base.images || 0) + current.images,
    videos: Number(base.videos || 0) + current.videos,
    total: Number(base.total || 0) + current.total
  };
}
function fmtTime(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('ja-JP', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' });
}

function archiveTimestamp(value) {
  const date = value ? new Date(value) : new Date();
  const d = Number.isFinite(date.getTime()) ? date : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function mediaKindFromSelection(selection) {
  const images = selection?.images !== false;
  const videos = selection?.videos !== false;
  if (images && videos) return 'media';
  if (images) return 'images';
  if (videos) return 'videos';
  return 'media';
}

function currentMediaKind() {
  return mediaKindFromSelection({ images: els.includeImages.checked, videos: els.includeVideos.checked });
}

function archiveFilename(handle, archive, zipNumber) {
  const safeHandle = String(target?.platform === 'bluesky' ? `bsky_${handle}` : target?.platform === 'threads' ? `threads_${handle}` : handle || 'media').replace(/[\/:*?"<>|]/g, '').replace(/^@/, '') || 'media';
  const kind = archive?.mediaKind || mediaKindFromSelection(archive?.selection);
  return `${safeHandle}_${archiveTimestamp(archive?.startedAt)}_${kind}_${String(zipNumber || 1).padStart(3, '0')}.zip`;
}

function saveDirectoryKey() {
  return `archive-directory:${state?.collectionId || target?.handle || 'default'}`;
}

async function openSaveDirectoryTab(expectedKey = currentSaveDirectoryInfo()?.key || null) {
  const params = new URLSearchParams({platform:target.platform, handle:target.handle, expectedKey:expectedKey || ''});
  await chrome.tabs.create({url:chrome.runtime.getURL('archive/directory.html') + '?' + params});
}

async function chooseDirectDirectory(expectedKey = currentSaveDirectoryInfo()?.key || null) {
  const platform=target?.platform, handle=target?.handle, collectionId=state?.collectionId;
  if (!collectionId || !platform || !handle || archiveIsRunning() || ['collecting','awaiting_confirmation'].includes(state?.status)) throw new Error('収集・ZIP保存を停止してから保存先を選択してください');
  let candidateKey=null,commitAttempted=false,rejected=false;
  globalThis.SMZDirectoryTrace?.emit('popup.picker.before',{expectedKey,collectionId});
  try {
    // ユーザー操作を維持するため、IDBやruntime通信をawaitする前に呼ぶ。
    const picked=await window.showDirectoryPicker({id:'simple-marugoto-zip-save-folder',mode:'readwrite',startIn:'downloads'});
    candidateKey=`archive-directory:change-${crypto.randomUUID()}`;
    globalThis.SMZDirectoryTrace?.emit('popup.picker.returned',{directoryKey:candidateKey,directoryName:picked.name});
    await globalThis.SMZFileSystem.setHandle(candidateKey,picked);
    commitAttempted=true;
    const result=await chrome.runtime.sendMessage({type:'SMZ_COMMIT_POPUP_SAVE_DIRECTORY',platform,handle,collectionId,
      saveDirectoryKey:expectedKey,candidateKey});
    rejected=result?.ok===false;
    globalThis.SMZDirectoryTrace?.emit('popup.directory.commit.result',{ok:result?.ok===true,directoryKey:candidateKey,directoryName:result?.saveDirectoryName||null});
    if(result?.ok!==true)throw new Error(result?.error||'保存先の確定結果を確認できません。画面を開き直してください');
    const committedKey=result.state?.archive?.saveDirectoryKey || result.state?.preferredSaveDirectoryKey || null;
    if(result.state?.collectionId!==collectionId || committedKey!==candidateKey)throw new Error('保存先の確定状態が一致しません。画面を開き直してください');
    collectionViewRevision++;state=result.state;
    return {saveMode:'directory',saveDirectoryKey:candidateKey,saveDirectoryName:result.saveDirectoryName,committedSaveDirectoryKey:candidateKey};
  } catch(error) {
    globalThis.SMZDirectoryTrace?.failure('popup.picker.failed',error,{expectedKey,directoryKey:candidateKey});
    // 応答消失時は既に確定した可能性があるので候補を消さない。
    if(candidateKey && (!commitAttempted || rejected)){try{await globalThis.SMZFileSystem.removeHandle(candidateKey);}catch{}}
    throw error;
  }
}

async function prepareSaveDestination() {
  const fs = globalThis.SMZFileSystem;
  if (!fs || !('showDirectoryPicker' in window)) {
    return { saveMode:'downloads', saveDirectoryKey:null, saveDirectoryName:null };
  }
  globalThis.SMZDirectoryTrace?.emit('popup.destination.prepare', globalThis.SMZDirectoryTrace.snapshot(state));
  const existingKey = state?.archive?.saveDirectoryKey || state?.preferredSaveDirectoryKey || null;
  const mustRepick = state?.archive?.pauseReason === 'save_permission';
  if (existingKey && !mustRepick) {
    try {
      // 許可の判定は選択タブと実書き込み側へ任せる。
      // 別コンテキストのqueryPermissionだけを理由に再選択を繰り返さない。
      const handle = await fs.getHandle(existingKey);
      if (handle) {
        globalThis.SMZDirectoryTrace?.emit('popup.destination.ready', {directoryKey:existingKey,directoryName:handle.name});
        return {saveMode:'directory', saveDirectoryKey:existingKey, saveDirectoryName:handle.name};
      }
    } catch (error) {
      if (!['SAVE_PERMISSION_REQUIRED','SAVE_DIRECTORY_MISSING'].includes(error?.code)) throw error;
    }
  }
  globalThis.SMZDirectoryTrace?.emit('popup.destination.reselect', {directoryKey:existingKey,pauseReason:state?.archive?.pauseReason||null});
  if (xUiSettings.popupDirectDirectory) {
    try {return await chooseDirectDirectory(existingKey);}
    catch(error){if(error?.name==='AbortError')return {cancelled:true};throw error;}
  }
  await openSaveDirectoryTab(existingKey);
  return {needsDirectorySelection:true};
}


function setNotice(message, error = false) {
  if (!message && Date.now() < noticeUntil) return;
  if (!message) {
    noticeUntil = 0;
    els.notice.className = 'notice hidden';
    els.statusPanel.classList.remove('has-notice');
    els.notice.textContent = '';
    return;
  }
  noticeUntil = Date.now() + 6000;
  els.notice.className = `notice${error ? ' error' : ''}`;
  els.statusPanel.classList.add('has-notice');
  els.notice.textContent = message;
}

function setStatusFeedback(message, error = false, duration = 6000) {
  statusFeedback = message ? { message, error, until: Date.now() + duration } : null;
}

function currentStatusFeedback() {
  if (!statusFeedback) return null;
  if (Date.now() >= statusFeedback.until) {
    statusFeedback = null;
    return null;
  }
  return statusFeedback;
}

function applyStatusFeedback() {
  const feedback = currentStatusFeedback();
  els.statusDetail.classList.remove('status-feedback-error');
  if (!feedback) return false;
  // 保存先行と[変更]は残し、説明行だけ操作結果へ置き換える。
  const summary = els.statusDetail.querySelector('.status-summary') || els.statusDetail;
  summary.textContent = feedback.message;
  summary.title = feedback.message;
  summary.classList.toggle('status-feedback-error', feedback.error);
  return true;
}

function setProgress(mode, percent = 0) {
  if (mode === 'none') {
    els.progressTrack.className = 'progress-track hidden';
    els.progressBar.style.width = '0%';
    els.statusPercent.textContent = '';
    return;
  }
  if (mode === 'indeterminate') {
    els.progressTrack.className = 'progress-track indeterminate';
    els.statusPercent.textContent = '';
    return;
  }
  els.progressTrack.className = 'progress-track';
  const p = Math.max(0, Math.min(100, percent));
  els.progressBar.style.width = `${p}%`;
  els.statusPercent.textContent = `${Math.round(p)}%`;
}

function archiveIsRunning() {
  return state?.archive?.status === 'archiving';
}

function currentSaveDirectoryInfo() {
  const key = state?.archive?.saveDirectoryKey || state?.preferredSaveDirectoryKey || null;
  const name = state?.archive?.saveDirectoryName || state?.preferredSaveDirectoryName || null;
  return key ? { key, name } : null;
}

let directoryChangePending = false;

function canChangeSaveDirectory() {
  const info = currentSaveDirectoryInfo();
  const collectionAllowsChange = !!state && state.status !== 'collecting' && state.status !== 'awaiting_confirmation';
  return !!(target && info?.key && collectionAllowsChange && !directoryChangePending && !archiveStartPending && !archiveIsRunning() && !archiveStopPending &&
    globalThis.SMZFileSystem && ('showDirectoryPicker' in window));
}

function renderSaveDirectoryChangeControl() {
  const info = currentSaveDirectoryInfo();
  if (!info || (!canChangeSaveDirectory() && !directoryChangePending && !archiveStartPending)) return;
  const detail = (els.statusDetail.textContent || '').replace(/\s*\/\s*保存先:.*$/, '');
  els.statusDetail.textContent = '';
  els.statusDetail.classList.add('has-save-directory');
  const summary = document.createElement('span');
  summary.className = 'status-summary';
  summary.textContent = detail;
  summary.title = detail;
  const line = document.createElement('span');
  line.className = 'save-dir-line';
  const name = document.createElement('span');
  name.className = 'save-dir-name';
  name.textContent = `保存先: ${info.name || '選択済み'}`;
  name.title = name.textContent;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'save-dir-change';
  button.textContent = '[変更]';
  button.title = '次のZIPから保存先フォルダを変更';
  button.disabled = !canChangeSaveDirectory();
  button.addEventListener('click', changeSaveDirectory);
  line.append(name, button);
  els.statusDetail.append(summary, line);
}

function isDeltaBoundaryMissing(value = state) {
  return value?.deltaMode === true && value?.deltaVerified !== true && value?.pauseReason === 'delta_boundary_missing';
}

function canReturnToPreviousDelta(value = state) {
  return value?.deltaMode === true && (isDeltaBoundaryMissing(value) || !Number(value?.archive?.savedZipCount || 0));
}

function archiveReachedEndForDelta(value = state) {
  const archive = value?.archive;
  if (archive?.status !== 'archive_complete') return false;
  const total = Number(archive.totalSelected || 0);
  const next = Number(archive.nextItemIndex ?? archive.processedItems ?? 0);
  return total >= 0 && next >= total;
}

function effectiveSavedKindsForDelta(field, value = state) {
  const saved = { ...(value?.[field] || {}) };
  if (archiveReachedEndForDelta(value)) {
    if (value.archive?.selection?.images) saved.images = true;
    if (value.archive?.selection?.videos) saved.videos = true;
  }
  return saved;
}

function archiveCoversCurrentCollectionForDelta(value = state) {
  if (!archiveReachedEndForDelta(value)) return false;
  const archive = value.archive;
  const completedAt = Number(value.completedAt || 0);
  const archiveCompletedAt = Number(archive?.collectionCompletedAt || 0);
  if (completedAt && archiveCompletedAt && completedAt !== archiveCompletedAt) return false;
  const selectedKeys = (Array.isArray(value.items) ? value.items : [])
    .filter(item => (item.type === 'image' && archive?.selection?.images) || (item.type === 'video' && archive?.selection?.videos))
    .map(item => item.key).filter(Boolean);
  if (Array.isArray(archive?.itemKeys)) {
    const frozen = new Set(archive.itemKeys);
    if (!selectedKeys.every(key => frozen.has(key))) return false;
  } else if (Number(archive?.totalSelected || 0) !== selectedKeys.length) {
    return false;
  }
  return true;
}

function allCurrentMediaArchivedForDelta(value = state) {
  const items = Array.isArray(value?.items) ? value.items : [];
  if (!items.length) return false;
  if (Array.isArray(value.savedItemKeys)) {
    const saved = new Set(value.savedItemKeys);
    return items.every(item => item?.key && saved.has(item.key));
  }
  if (!archiveCoversCurrentCollectionForDelta(value)) return false;
  const saved = effectiveSavedKindsForDelta(value.deltaMode ? 'deltaSavedKinds' : 'savedKinds', value);
  return (!value.counts?.images || saved.images === true) &&
    (!value.counts?.videos || saved.videos === true);
}

function canCheckNewMedia() {
  if (state?.status !== 'complete' || !(['bluesky','threads'].includes(target?.platform) ? target?.platform === 'threads' ? /^\d{5,30}$/ : /^[a-zA-Z0-9._~-]{1,80}$/ : /^\d+$/).test(String(state.newestPostId || ''))) return false;
  if (state.archive?.status !== 'archive_complete') return false;
  if (state.deltaMode && state.deltaVerified !== true) return false;
  return allCurrentMediaArchivedForDelta(state);
}

function setArchiveUiLock(locked) {
  els.includeImages.disabled = locked;
  els.includeVideos.disabled = locked;
  els.restartBtn.disabled = locked;
  document.querySelectorAll('input[name="split"], input[name="downloadLimit"]').forEach((input) => {
    input.disabled = locked;
  });
  els.collectBtn.title = locked ? 'ZIP保存中は収集操作できません' : '';
  els.stopCollectBtn.title = locked ? 'ZIP保存中は収集操作できません' : '';
}

function render() {
  const supported = !!target;
  els.targetHandle.textContent = supported ? `@${target.handle}` : '—';
  const isBsky = target?.platform === 'bluesky';
  const isThreads = target?.platform === 'threads';
  const isApi = isBsky || isThreads;
  document.querySelector('.subtitle').textContent = isBsky ? 'Bluesky メディア一括保存' : isThreads ? 'Threads メディア一括保存' : 'X メディア一括保存';
  els.targetHint.textContent = 'X／Bluesky／Threadsのプロフィールを開いてください';
  els.targetHint.classList.toggle('hidden', supported);
  els.collectionModeRow.classList.toggle('hidden', !supported || isApi);

  els.imageCount.textContent = fmtCount(state?.counts?.images);
  els.videoCount.textContent = fmtCount(state?.counts?.videos);
  const selectedMediaCount = (els.includeImages.checked ? Number(state?.counts?.images || 0) : 0)
    + (els.includeVideos.checked ? Number(state?.counts?.videos || 0) : 0);
  const emptySelection = !!state && ['paused','complete'].includes(state.status) && selectedMediaCount === 0;
  const collectedMediaCount = Number(state?.counts?.images || 0) + Number(state?.counts?.videos || 0);
  els.mediaHint.textContent = emptySelection
    ? collectedMediaCount === 0
      ? '取得済みのメディアはありません。上の収集状況を確認してください。'
      : '選択したメディアは0件です。画像・動画のチェックを変更してください。'
    : '画像は原寸を優先。動画にはアニメーションGIFを含みます。';
  els.mediaHint.classList.toggle('empty-selection', emptySelection);

  const archivingNow = archiveIsRunning();
  const collectionComplete = state?.status === 'complete';
  const largeConfirmation = state?.status === 'awaiting_confirmation';
  const resetConfirmation = pendingConfirmation === 'reset';
  const boundaryMissingDelta = isDeltaBoundaryMissing(state);
  const confirmationActive = largeConfirmation || resetConfirmation;
  const manualCollecting = state?.status === 'collecting' && state?.collectionMode === 'manual';
  const deltaCollecting = state?.status === 'collecting' && state?.deltaMode === true && !state.repairMode;
  const modeLocked = archivingNow || confirmationActive || ['collecting', 'rate_limited'].includes(state?.status);
  const shownMode = modeLocked ? (state?.collectionMode || preferredCollectionMode) : preferredCollectionMode;
  document.querySelectorAll('input[name="collectionMode"]').forEach((input) => {
    input.checked = input.value === shownMode;
    input.disabled = modeLocked;
  });
  els.collectBtn.disabled = archivingNow || confirmationActive || !supported || boundaryMissingDelta || (isApi && (!target.apiReady || (state?.resumeAt > Date.now() && state?.pauseReason === 'rate_limit'))) || collectionComplete || state?.status === 'rate_limited' || manualFinishBusy || (state?.status === 'collecting' && (!manualCollecting || deltaCollecting || (!state?.counts?.total && !state?.repairMode)));
  els.stopCollectBtn.disabled = archivingNow || confirmationActive || !(state?.status === 'collecting' || state?.status === 'rate_limited');
  setArchiveUiLock(archivingNow);
  els.resumeRow.classList.add('hidden');
  els.newOnlyBtn.classList.add('hidden');
  els.newOnlyBtn.disabled = true;
  els.rescanBtn.classList.add('hidden');
  els.rescanBtn.disabled = true;
  els.restartBtn.textContent = canReturnToPreviousDelta(state) ? '前回に戻す' : '進捗をリセット';
  els.confirmRow.classList.add('hidden');
  els.confirmActionBtn.classList.remove('danger');
  els.confirmActionBtn.classList.add('primary');
  els.statusPanel.classList.remove('archive-error');
  els.statusDetail.classList.remove('status-feedback-error');
  els.statusDetail.classList.remove('has-save-directory');
  setNotice('');

  if (confirmationActive) {
    els.statusPanel.title = '';
    els.zipBtn.disabled = true;
    els.stopZipBtn.disabled = true;
    els.confirmRow.classList.remove('hidden');
    setProgress('none');

    if (resetConfirmation && canReturnToPreviousDelta(state)) {
      els.statusTitle.textContent = '前回の収集状態に戻しますか？';
      els.statusDetail.textContent = '今回の差分チェック結果は破棄します。前回の収集結果とZIP情報は維持されます。';
      els.confirmCancelBtn.textContent = 'やめる';
      els.confirmActionBtn.textContent = '前回に戻す';
    } else if (resetConfirmation) {
      els.statusTitle.textContent = '収集進捗をリセットしますか？';
      els.statusDetail.textContent = '収集状態とZIP進捗を削除します。保存済みのZIPファイルは削除されません。';
      els.confirmCancelBtn.textContent = 'やめる';
      els.confirmActionBtn.textContent = 'リセット';
      els.confirmActionBtn.classList.remove('primary');
      els.confirmActionBtn.classList.add('danger');
    } else {
      els.statusTitle.textContent = `約${fmtCount(state?.displayMediaCount)}件のメディアがあります`;
      els.statusDetail.textContent = '収集に長時間かかる場合があります。このまま収集を開始しますか？';
      els.confirmCancelBtn.textContent = 'キャンセル';
      els.confirmActionBtn.textContent = '続ける';
    }
    return;
  }

  if (!supported) {
    els.statusTitle.textContent = '対象ユーザーを確認できません';
    els.statusDetail.textContent = 'X・Bluesky・Threadsで保存したいユーザーのプロフィールを開いてください。';
    setProgress('none');
    els.collectBtn.textContent = 'メディアを収集';
  } else if (!state) {
    els.statusTitle.textContent = isApi && !target.apiReady ? (target.apiError ? 'APIに接続できません' : `${isThreads ? 'Threads' : 'Bluesky'}のアカウントを確認中…`) : '準備完了';
    els.statusDetail.textContent = isApi ? (target.apiError || (isThreads ? '認証済みAPIで投稿メディアを取得します。スクロール不要です。' : '公開APIで画像と動画をまとめて取得します。スクロール不要です。')) : preferredCollectionMode === 'manual'
      ? '開始後はXの /media を自分でスクロールして収集します。'
      : '「メディアを収集」を押すと /media を順番に確認します。';
    setProgress('none');
    els.collectBtn.textContent = 'メディアを収集';
  } else {
    const total = state.counts?.total || 0;
    const cumulative = cumulativeCountsForState(state);
    const cumulativeLabel = state.deltaMode && cumulative ? ` / 累計 ${fmtCount(cumulative.total)}件` : '';
    const expected = Number(state.displayMediaCount || 0);
    const detailBase = state.repairMode ? `追加 ${fmtCount(total)}件${cumulativeLabel} / 不足分を再確認中` : state.deltaMode
      ? `新規 ${fmtCount(total)}件${cumulativeLabel} / 前回の投稿まで確認中`
      : expected > 0 && !isApi
      ? `${fmtCount(total)}件検出 / X表示 約${fmtCount(expected)}件`
      : `${fmtCount(total)}件検出`;
    els.statusPanel.title = `開始: ${fmtTime(state.startedAt)}\n最終処理: ${fmtTime(state.updatedAt)}\n最新Post ID: ${state.newestPostId || '—'}\n最古Post ID: ${state.oldestPostId || '—'}\n${state.deltaMode ? `前回の境界: ${state.deltaBaselinePostId}\n` : ''}今回: ${fmtCount(total)}件${state.deltaMode && cumulative ? `\n累計: ${fmtCount(cumulative.total)}件` : ''}`;

    if (state.status === 'collecting') {
      if (isApi) {
        const service = isThreads ? 'Threads' : 'Bluesky';
        els.statusTitle.textContent = state.repairMode ? `${service}の不足分を再収集中…` : state.deltaMode ? `${service}の新規分を確認中…` : `${service} APIから収集中…`;
        const scanned = Number(state.scannedPosts || 0);
        els.statusDetail.textContent = `${detailBase}${scanned ? ` / ${fmtCount(scanned)}投稿確認` : ''} / ${fmtCount(state.pagesFetched || 0)}ページ取得。画面を閉じても収集を続けます`;
        setProgress('indeterminate');
        els.collectBtn.textContent = 'メディアを収集中';
      } else if (manualCollecting) {
        els.statusTitle.textContent = state.repairMode ? '手動で不足分を再収集中' : state.deltaMode ? '手動で新規分を確認中' : '手動スクロールで収集中';
        els.statusDetail.textContent = manualFinishFeedback || (state.deltaMode && !state.repairMode
          ? `前回の投稿までスクロールすると自動終了 / 新規 ${fmtCount(total)}件。途中保存は「停止」`
          : `Xの /media を下へスクロール。終わったら青い「収集を完了」 / ${detailBase}`);
        setProgress('indeterminate');
        els.collectBtn.textContent = state.deltaMode && !state.repairMode ? '新規分を収集中' : manualFinishBusy ? '読込終了を確認中…' : '収集を完了';
      } else {
        els.statusTitle.textContent = state.collectionPhase === 'final_check'
          ? (state.deltaMode ? '前回位置の確認中…' : '収集の最終確認中…')
          : (state.repairMode ? '不足分を再収集中…' : state.deltaMode ? '新規分をチェック中…' : '収集中…');
        els.statusDetail.textContent = state.collectionPhase === 'final_check'
          ? `追加のメディアと通信を確認中。終了後にZIP保存できます / ${detailBase}`
          : state.deltaMode && !state.repairMode ? `前回の投稿位置に到達したら自動終了 / ${detailBase}` : `Xのメディアページを確認中 / ${detailBase}`;
        setProgress('indeterminate');
        els.collectBtn.textContent = 'メディアを収集中';
      }
    } else if (state.status === 'rate_limited') {
      els.statusTitle.textContent = state.rateLimitSimulated ? '疑似429テスト：一時停止中' : 'Xのアクセス制限により一時停止中';
      const waitLabel = state.resumeAt ? `${fmtTime(state.resumeAt)}ごろ待機解除予定` : '再開待機中';
      // ステータス欄は2行固定。青ボタンが必要になる条件を省略しない。
      els.statusDetail.textContent = state.rateLimitSimulated
        ? `${waitLabel}。疑似429（実際の429ではありません）。`
        : `${waitLabel}。Xタブで再開を試み、動かなければ青ボタンから操作。`;
      setProgress('none');
      els.collectBtn.textContent = '待機中';
    } else if (state.status === 'paused') {
      const largeCancelled = state.pauseReason === 'large_cancelled';
      const resumeReady = state.pauseReason === 'resume_ready';
      if (boundaryMissingDelta) {
        const previousTotal = Number(state.deltaBaselineCounts?.total || cumulative?.total || 0);
        els.statusTitle.textContent = '前回の保存位置を確認できません';
        els.statusDetail.textContent = `今回候補 ${fmtCount(total)}件は未確定です / 前回まで累計 ${fmtCount(previousTotal)}件。「前回に戻す」から安全に復帰してください。`;
      } else {
        els.statusTitle.textContent = isApi && state.pauseReason === 'rate_limit' ? `${isThreads ? 'Threads' : 'Bluesky'}のアクセス制限で停止しました` : state.pauseReason === 'previous_missing'
          ? '前回の収集状態を復元できません'
          : largeCancelled
          ? '大規模アカウントの収集を開始しませんでした'
          : resumeReady
            ? (state.rateLimitSimulated ? '疑似429テスト：手動再開待ち' : '待機時間が終了しました')
            : '前回の作業があります';
        const reason = ['error','auth'].includes(state.pauseReason) ? ` / ${state.lastError || 'エラーで停止'}` : '';
        els.statusDetail.textContent = isApi && state.pauseReason === 'rate_limit' ? `${detailBase} / ${fmtTime(state.resumeAt)}以降に手動で再開してください` : state.pauseReason === 'previous_missing'
          ? state.lastError
          : largeCancelled
          ? `X表示 約${fmtCount(state.displayMediaCount)}件 / 大きな青ボタンから再度開始できます`
          : resumeReady
            ? `${detailBase} / Xのメディアページを開き「収集を再開」を押してください`
            : `@${state.handle} / ${detailBase}${reason}${total ? ' / ここまでをZIP保存できます' : ''}`;
      }
      setProgress('none');
      els.resumeRow.classList.remove('hidden');
      els.collectBtn.textContent = boundaryMissingDelta ? '境界を確認できません' : '収集を再開';
    } else if (state.status === 'complete' || state.status === 'archive_complete' || state.status === 'archive_paused' || state.status === 'archive_error') {
      els.statusTitle.textContent = state.lastNewCheckResult === 0 ? (state.lastCheckWasRepair ? '追加のメディアはありません' : '新規メディアはありません') :
        state.archive?.status === 'archive_complete' ? 'ZIP保存完了' : state.repairMode ? '不足分の収集完了' : state.deltaMode ? '新規分の収集完了' : '収集完了';
      els.statusDetail.textContent = state.lastNewCheckResult === 0
        ? `前回の収集・ZIP情報はそのままです / 最終確認 ${fmtTime(state.lastNewCheckAt)}`
        : state.deltaMode && cumulative
          ? `今回 ${fmtCount(total)}件（画像 ${fmtCount(state.counts?.images)} / 動画 ${fmtCount(state.counts?.videos)}） / 累計 ${fmtCount(cumulative.total)}件`
          : `画像 ${fmtCount(state.counts?.images)}件 / 動画 ${fmtCount(state.counts?.videos)}件${state.deltaMode ? '（新規のみ）' : ''}`;
      setProgress('none');
      els.collectBtn.textContent = '収集完了';
      els.resumeRow.classList.remove('hidden');
      els.newOnlyBtn.classList.remove('hidden');
      els.newOnlyBtn.disabled = archivingNow || !canCheckNewMedia();
      els.rescanBtn.classList.remove('hidden');
      els.rescanBtn.disabled = archivingNow || !(Number(state.counts?.total || 0) === 0 || canCheckNewMedia());
      if (state.deltaMode && !canCheckNewMedia()) {
        els.newOnlyBtn.title = '次のチェック前に、今回の新規画像・動画をすべてZIP保存してください';
      } else {
        els.newOnlyBtn.title = '前回の収集位置までを確認し、新しく追加されたメディアだけを取得';
      }
    }
  }

  const archive = state?.archive;
  if (isApi && target.apiError && archive?.status !== 'archiving') {
    els.statusTitle.textContent = `${isThreads ? 'Threads' : 'Bluesky'}の操作を確認してください`;
    els.statusDetail.textContent = target.apiError;
  }
  if (archiveStopPending && archive?.status !== 'archiving') archiveStopPending = false;
  if (boundaryMissingDelta) {
    els.zipBtn.textContent = 'ZIP保存できません';
  } else if (archiveStopPending && archive?.status === 'archiving') {
    els.resumeRow.classList.add('hidden');
    const p = Math.round((archive.progress || 0) * 100);
    els.statusTitle.textContent = 'ZIP保存を停止しています…';
    els.statusDetail.textContent = '作成途中のZIPを削除しています。完了後、最後に保存済みのZIPから再開できます。';
    setProgress('determinate', p);
    els.zipBtn.textContent = '停止処理中…';
  } else if (archive?.status === 'archiving') {
    els.resumeRow.classList.add('hidden');
    const p = Math.round((archive.progress || 0) * 100);
    els.statusTitle.textContent = 'ZIPを作成中…';
    els.statusDetail.textContent = `${archiveFilename(state.handle, archive, archive.currentZipNumber || 1)} / ${fmtCount(archive.processedItems)} / ${fmtCount(archive.totalSelected)}ファイル`;
    setProgress('determinate', p);
    els.zipBtn.textContent = 'ZIP作成中…';
  } else if (archive?.status === 'archive_paused') {
    const debugStop = archive.pauseReason === 'batch_limit';
    const userCancelled = archive.pauseReason === 'user_cancelled';
    const runtimeInterrupted = archive.pauseReason === 'runtime_interrupted';
    const savePermission = archive.pauseReason === 'save_permission';
    els.statusTitle.textContent = debugStop
      ? '5ファイルの保存が完了しました'
      : userCancelled
        ? 'ZIP保存をキャンセルしました'
        : savePermission
          ? '保存先フォルダを再選択してください'
          : runtimeInterrupted
            ? 'ZIP処理が中断されました'
            : 'ZIP作成を中断しました';
    const nextPosition = Math.min((archive.nextItemIndex || archive.processedItems || 0) + 1, archive.totalSelected || 0);
    els.statusDetail.textContent = debugStop
      ? `${fmtCount(archive.processedItems)} / ${fmtCount(archive.totalSelected)}件まで処理済み。次回は${fmtCount(nextPosition)}件目から保存します。`
      : userCancelled
        ? '保存ダイアログがキャンセルされました。同じZIPから安全に再開できます。'
        : savePermission
          ? '「ZIP保存を再開」を押すと保存先フォルダをもう一度選択できます。'
          : runtimeInterrupted
            ? '前回のZIP処理は終了していません。続きから再開できます。'
            : `${fmtCount(archive.processedItems)} / ${fmtCount(archive.totalSelected)}ファイル処理済み。次のZIPから再開できます。`;
    setProgress('determinate', (archive.progress || 0) * 100);
    els.zipBtn.textContent = 'ZIP保存を再開';
  } else if (archive?.status === 'archive_error' && !/^選択されたメディアがありません$/.test(archive.lastError || '')) {
    els.statusTitle.textContent = 'ZIP作成エラー';
    els.statusDetail.textContent = archive.lastError || 'ZIP作成中にエラーが発生しました';
    setProgress('determinate', (archive.progress || 0) * 100);
    els.zipBtn.textContent = 'ZIP保存を再開';
    els.statusPanel.classList.add('archive-error');
  } else if (archive?.status === 'archive_complete') {
    els.statusTitle.textContent = state?.lastNewCheckResult === 0 ? '新規メディアはありません' : 'ZIP保存完了';
    const savedTo = archive.saveDirectoryName ? ` / 保存先: ${archive.saveDirectoryName}` : '';
    const cumulative = cumulativeCountsForState(state);
    els.statusDetail.textContent = state?.lastNewCheckResult === 0
      ? `前回のZIPを維持 / 保存先: ${archive.saveDirectoryName || '前回の保存先'}`
      : state?.deltaMode && cumulative
        ? `今回 ${fmtCount(archive.processedItems)}件を処理 / 累計 ${fmtCount(cumulative.total)}件 / ${fmtCount(archive.savedZipCount)}個のZIPを保存${archive.failedItems ? ` / 取得失敗 ${fmtCount(archive.failedItems)}件` : ''}${savedTo}`
        : `${fmtCount(archive.processedItems)}件を処理 / ${fmtCount(archive.savedZipCount)}個のZIPを保存${archive.failedItems ? ` / 取得失敗 ${fmtCount(archive.failedItems)}件` : ''}${savedTo}`;
    setProgress('determinate', 100);
    const selectedNow = (els.includeImages.checked ? Number(state?.counts?.images || 0) : 0) + (els.includeVideos.checked ? Number(state?.counts?.videos || 0) : 0);
    const sameSelection = currentMediaKind() === (archive.mediaKind || mediaKindFromSelection(archive.selection));
    els.zipBtn.textContent = !sameSelection
      ? '新規にZIPで保存'
      : selectedNow > Number(archive.totalSelected || 0)
        ? '新規分をZIPで保存'
        : '保存済み';
  } else {
    els.zipBtn.textContent = 'ZIPで保存';
  }

  renderSaveDirectoryChangeControl();
  applyStatusFeedback();

  const hasCollectedMedia = (state?.counts?.total || 0) > 0;
  const collectionCanZip = ['paused', 'complete'].includes(state?.status);
  const canZip = supported && state && hasCollectedMedia && collectionCanZip;
  const selectedNow = (els.includeImages.checked ? Number(state?.counts?.images || 0) : 0) + (els.includeVideos.checked ? Number(state?.counts?.videos || 0) : 0);
  const sameSelectionAsArchive = currentMediaKind() === (state?.archive?.mediaKind || mediaKindFromSelection(state?.archive?.selection));
  const nothingNewAfterComplete = state?.archive?.status === 'archive_complete' && sameSelectionAsArchive && selectedNow <= Number(state.archive.totalSelected || 0);
  els.zipBtn.disabled = boundaryMissingDelta || directoryChangePending || archiveStartPending || !canZip || !selectedNow || archiveIsRunning() || nothingNewAfterComplete;
  els.stopZipBtn.disabled = !archiveIsRunning() || archiveStopPending;
}

async function refresh() {
  if (directoryChangePending) return;
  if (!target) {
    state = null;
    render();
    return;
  }
  const revision = collectionViewRevision;
  const requestId = ++refreshRequestId;
  const selectedTarget = {platform:target.platform, handle:target.handle};
  const result = await chrome.runtime.sendMessage({ type:'SMZ_GET_COLLECTION', ...selectedTarget });
  if (directoryChangePending || revision !== collectionViewRevision || requestId !== refreshRequestId ||
      target?.platform !== selectedTarget.platform || target?.handle !== selectedTarget.handle) {
    globalThis.SMZDirectoryTrace?.emit('popup.state.discarded', globalThis.SMZDirectoryTrace.snapshot(result?.state));
    return;
  }
  state = result?.state || null;
  globalThis.SMZDirectoryTrace?.changed('popup.state.loaded', selectedTarget.platform+':'+selectedTarget.handle, globalThis.SMZDirectoryTrace.snapshot(state));
  render();
}

async function bskyPermissionReady() {
  if (target?.platform !== 'bluesky' || !target.pds) return false;
  const origin = `${target.pds}/*`;
  try {
    if (await chrome.permissions.contains({ origins:[origin] })) return true;
    // 利用者が青ボタンを押した時だけ、投稿者のPDSという単一originの許可を確認する。
    const granted = await chrome.permissions.request({ origins:[origin] });
    if (!granted) {
      target.apiError = '元の画像・動画を取得するにはPDSへのアクセス許可が必要です';
      render();
    }
    return granted;
  } catch (error) {
    target.apiError = `PDSへのアクセス許可を確認できません：${String(error.message || error)}`;
    render();
    return false;
  }
}

async function threadsMediaPermissionReady() {
  if (target?.platform !== 'threads') return true;
  const urls = (state?.items || []).filter(item => item.type === 'image' ? els.includeImages.checked : els.includeVideos.checked).map(item => item.url);
  if (urls.some(url => !url)) { setNotice('ThreadsのメディアURLがありません。再収集してからZIP保存してください', true); return false; }
  const origins = [...new Set(urls.map(url => {
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:' || !/(?:^|\.)(?:cdninstagram\.com|fbcdn\.net)$/.test(u.hostname)) return null;
      return `${u.origin}/*`;
    } catch { return null; }
  }))];
  if (origins.includes(null) || origins.length > 20) { setNotice('Threadsの配信先が不明です。URLを再取得してください', true); return false; }
  try {
    const pending = [];
    for (const origin of origins) if (!await chrome.permissions.contains({origins:[origin]})) pending.push(origin);
    if (pending.length && !await chrome.permissions.request({origins:pending})) {
      setNotice('Threadsの画像・動画配信先へのアクセス許可が必要です',true);
      return false;
    }
    return true;
  } catch { setNotice('Threadsの配信先へのアクセス許可を確認できません',true); return false; }
}

async function beginCollection(restart) {
  manualFinishFeedback = '';
  if (['bluesky','threads'].includes(target?.platform)) {
    if (!target.apiReady || (target.platform === 'bluesky' && !await bskyPermissionReady())) return;
    const result = await chrome.runtime.sendMessage({
      type:target.platform === 'threads' ? 'SMZ_THREADS_START_COLLECTION' : 'SMZ_BSKY_START_COLLECTION', handle:target.handle, restart
    });
    if (!result?.ok) { target.apiError = result?.error || `${target.platform === 'threads' ? 'Threads' : 'Bluesky'}から収集できませんでした`; }
    else { state = result.state; target.apiError = null; }
    render();
    return;
  }
  setNotice('');
  const result = await chrome.runtime.sendMessage({
    type:'SMZ_START_COLLECTION',
    platform:'x', handle:target.handle, tabId:activeTab.id, restart,
    collectionMode: preferredCollectionMode,
    forceReload: state?.captureReloadRequired === true || preferredCollectionMode !== 'manual' || state?.status !== 'paused'
  });
  if (!result?.ok) setNotice(result?.error || '収集を開始できませんでした', true);
  else state = result.state;
  render();
}

async function checkNewMedia({ rescan = false } = {}) {
  const canRepair = state?.status === 'complete' && !archiveIsRunning() && (Number(state.counts?.total || 0) === 0 || canCheckNewMedia());
  if (!target || !activeTab || !(rescan ? canRepair : canCheckNewMedia())) return;
  setNotice('');
  els.newOnlyBtn.disabled = true;
  els.rescanBtn.disabled = true;
  if (target.platform === 'bluesky' && !await bskyPermissionReady()) return;
  const result = await chrome.runtime.sendMessage(['bluesky','threads'].includes(target.platform) ? {
    type:target.platform === 'threads' ? 'SMZ_THREADS_START_COLLECTION' : 'SMZ_BSKY_START_COLLECTION', handle:target.handle, newOnly:!rescan, rescan
  } : {
    type: 'SMZ_START_COLLECTION', platform: 'x', handle: target.handle,
    tabId: activeTab.id, newOnly: !rescan, rescan, collectionMode: preferredCollectionMode,
    forceReload: true
  });
  if (result?.ok) state = result.state;
  render();
  if (!result?.ok) {
    const message = result?.error || '新規分の確認を開始できませんでした';
    const isSafetyGuide = message === '差分確認前に前回のZIP保存を完了してください' ||
      message === '差分チェック前に前回のZIP保存を完了してください';
    setNotice(message, !isSafetyGuide);
  }
}

els.newOnlyBtn.addEventListener('click', checkNewMedia);
els.rescanBtn.addEventListener('click', () => checkNewMedia({ rescan: true }));

els.optionsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
els.collectBtn.addEventListener('click', async () => {
  if (!target) return;
  if (!['bluesky','threads'].includes(target?.platform) && state?.status === 'collecting' && state.collectionMode === 'manual') {
    if (manualFinishBusy) return;
    manualFinishBusy = true;
    manualFinishFeedback = '';
    render();
    try {
      const result = await chrome.runtime.sendMessage({
        type: 'SMZ_FINISH_MANUAL_COLLECTION', platform: 'x', handle: target.handle,
        collectionId: state.collectionId, tabId: state.collectionTabId || activeTab?.id
      });
      if (!result?.ok) manualFinishFeedback = result?.error || '手動収集を完了できませんでした';
    } catch (error) {
      manualFinishFeedback = error?.message || '手動収集を完了できませんでした';
    } finally {
      manualFinishBusy = false;
      await refresh();
    }
    return;
  }
  if (state?.status === 'paused') {
    await beginCollection(false);
    return;
  }
  await beginCollection(!state);
});
els.stopCollectBtn.addEventListener('click', async () => {
  const result = await chrome.runtime.sendMessage(['bluesky','threads'].includes(target?.platform) ? { type:target.platform === 'threads' ? 'SMZ_THREADS_STOP_COLLECTION' : 'SMZ_BSKY_STOP_COLLECTION',handle:target.handle } : { type:'SMZ_STOP_COLLECTION', platform:'x', handle:target.handle, tabId:activeTab.id });
  if (!result?.ok) setNotice(result?.error || '停止できませんでした', true);
  await refresh();
});
els.restartBtn.addEventListener('click', () => {
  if (!state || archiveIsRunning()) return;
  pendingConfirmation = 'reset';
  render();
});

els.confirmCancelBtn.addEventListener('click', async () => {
  if (pendingConfirmation === 'reset') {
    pendingConfirmation = null;
    render();
    return;
  }

  if (state?.status === 'awaiting_confirmation' && target) {
    const result = await chrome.runtime.sendMessage({
      type:'SMZ_COLLECTION_LARGE_CANCELLED',
      platform:'x',
      handle:target.handle,
      tabId:activeTab?.id
    });
    if (!result?.ok) setNotice(result?.error || '収集をキャンセルできませんでした', true);
    await refresh();
  }
});

els.confirmActionBtn.addEventListener('click', async () => {
  if (pendingConfirmation === 'reset') {
    const returnToPrevious = canReturnToPreviousDelta(state);
    const directoryKey = state?.archive?.saveDirectoryKey || state?.preferredSaveDirectoryKey || null;
    const result = await chrome.runtime.sendMessage({
      type: returnToPrevious ? (target?.platform === 'bluesky' ? 'SMZ_BSKY_CANCEL_DELTA' : target?.platform === 'threads' ? 'SMZ_THREADS_CANCEL_DELTA' : 'SMZ_CANCEL_DELTA') : 'SMZ_RESET_COLLECTION', platform:target?.platform || 'x', handle:target.handle
    });
    pendingConfirmation = null;
    if (!result?.ok) {
      setNotice(result?.error || '操作できませんでした', true);
    } else if (!returnToPrevious && directoryKey && globalThis.SMZFileSystem) {
      try { await SMZFileSystem.removeHandle(directoryKey); } catch {}
    }
    await refresh();
    return;
  }

  if (state?.status === 'awaiting_confirmation' && target) {
    const result = await chrome.runtime.sendMessage({
      type:'SMZ_COLLECTION_LARGE_CONFIRMED',
      platform:'x',
      handle:target.handle,
      tabId:activeTab?.id
    });
    if (!result?.ok) setNotice(result?.error || '収集を開始できませんでした', true);
    await refresh();
  }
});

async function changeSaveDirectory() {
  if (!canChangeSaveDirectory()) return;
  directoryChangePending = true;
  collectionViewRevision++;
  try {
    if (xUiSettings.popupDirectDirectory) {
      const destination=await chooseDirectDirectory();
      setStatusFeedback(`保存先を「${destination.saveDirectoryName}」に変更しました。次のZIPから使用します。`);
    } else await openSaveDirectoryTab();
  } catch (error) {
    setStatusFeedback(error?.name==='AbortError' ? 'フォルダ選択が中断されました。保存先は変更していません。' :
      error?.message || '保存先を変更できませんでした', error?.name!=='AbortError');
  } finally {
    directoryChangePending = false;
    render();
  }
}

async function startArchive() {
  if (directoryChangePending || archiveStartPending) return;
  archiveStartPending = true;
  const traceId = globalThis.SMZDirectoryTrace?.id();
  globalThis.SMZDirectoryTrace?.setScope({traceId,platform:target?.platform,account:target?.handle});
  globalThis.SMZDirectoryTrace?.emit('popup.zip.click', globalThis.SMZDirectoryTrace.snapshot(state));
  collectionViewRevision++;
  setStatusFeedback('');
  render();
  try {
  const split = document.querySelector('input[name="split"]:checked')?.value || 'auto';
    const limitValue = document.querySelector('input[name="downloadLimit"]:checked')?.value || '5';
    const runLimit = limitValue === '5' ? 5 : null;

    const selectedCount = (els.includeImages.checked ? Number(state?.counts?.images || 0) : 0)
      + (els.includeVideos.checked ? Number(state?.counts?.videos || 0) : 0);
    if (!selectedCount) {
      render(); // 権限や保存先を要求する前に、画面内の案内だけ更新する。
      return;
    }
    if (target?.platform === 'bluesky' && !await bskyPermissionReady()) return;
    if (target?.platform === 'threads' && !await threadsMediaPermissionReady()) return;
    const expectedSaveDirectoryKey = currentSaveDirectoryInfo()?.key || null;
    const destination = await prepareSaveDestination();
    if (destination.needsDirectorySelection) {
      setStatusFeedback('別タブで保存先を選んだ後、この画面を開き直してZIP保存を開始してください。「常に許可」を選んでいない場合は、連続するZIP保存がすべて終わるまで選択タブを閉じないでください。');
      return;
    }
    if (destination.cancelled) {
      setNotice('保存先フォルダの選択をキャンセルしました。');
      return;
    }
    if (destination.fallback) {
      setNotice('フォルダ直接保存を利用できないため、Chrome標準のダウンロード方式で保存します。');
    }

    const result = await chrome.runtime.sendMessage({
      type:'SMZ_START_ARCHIVE',
      traceId,
      expectedSaveDirectoryKey: destination.committedSaveDirectoryKey || expectedSaveDirectoryKey,
      platform:target.platform,
      handle:target.handle,
      selection:{ images:els.includeImages.checked, videos:els.includeVideos.checked },
      splitMode:split,
      runLimit,
      saveMode: destination.saveMode,
      saveDirectoryKey: destination.saveDirectoryKey,
      saveDirectoryName: destination.saveDirectoryName
    });
    globalThis.SMZDirectoryTrace?.emit('popup.zip.startResult', {ok:result?.ok===true,errorMessage:result?.error||null,...globalThis.SMZDirectoryTrace.snapshot(result?.state)});
    collectionViewRevision++;
    if (!result?.ok) setNotice(result?.error || 'ZIP作成を開始できませんでした', true);
    await refresh();
  } catch (error) {
    setStatusFeedback(error?.message || 'ZIP保存を開始できませんでした', true);
  } finally {
    globalThis.SMZDirectoryTrace?.emit('popup.zip.operationFinished', globalThis.SMZDirectoryTrace.snapshot(state));
    globalThis.SMZDirectoryTrace?.setScope({});
    archiveStartPending = false;
    render();
  }
}

els.zipBtn.addEventListener('click', startArchive);
els.stopZipBtn.addEventListener('click', async () => {
  if (!archiveIsRunning() || archiveStopPending) return;
  archiveStopPending = true;
  noticeUntil = 0;
  setNotice('');
  render();
  const result = await chrome.runtime.sendMessage({
    type:'SMZ_STOP_ARCHIVE',
    platform:target?.platform,
    handle:target?.handle,
    jobId:state?.archive?.jobId || null
  });
  if (!result?.ok) {
    archiveStopPending = false;
    setNotice(result?.error || 'ZIP保存を停止できませんでした', true);
  }
  await refresh();
});
document.querySelectorAll('input[name="collectionMode"]').forEach((input) => {
  input.addEventListener('change', async () => {
    if (input.disabled) return;
    preferredCollectionMode = input.value === 'manual' ? 'manual' : 'auto';
    await saveSettings();
    render();
  });
});

els.includeImages.addEventListener('change', async () => {
  noticeUntil = 0; setNotice('');
  await saveSettings();
  render();
});
els.includeVideos.addEventListener('change', async () => {
  noticeUntil = 0; setNotice('');
  await saveSettings();
  render();
});
document.querySelectorAll('input[name="split"], input[name="downloadLimit"]').forEach((input) => {
  input.addEventListener('change', async () => {
    await saveSettings();
    render();
  });
});

(async () => {
  [activeTab] = await chrome.tabs.query({ active:true, currentWindow:true });
  target = parseTarget(activeTab?.url || '');
  globalThis.SMZDirectoryTrace?.emit('popup.open', {platform:target?.platform||null,account:target?.handle||null});
  await loadSettings();
  if (['bluesky','threads'].includes(target?.platform)) {
    const result = await chrome.runtime.sendMessage({ type:target.platform === 'threads' ? 'SMZ_THREADS_GET_PROFILE' : 'SMZ_BSKY_GET_PROFILE',actor:target.handle });
    if (result?.ok) { target.handle = result.profile.handle; target.did = result.profile.did; target.pds = result.pds; target.apiReady = true; }
    else target.apiError = result?.error || `${target.platform === 'threads' ? 'Threads' : 'Bluesky'}のプロフィールを取得できません`;
  }
  // 緑の完了チェックは、ユーザーが拡張アイコンを押してポップアップを開いた時点で確認済みにする。
  // ZIP完了そのものの状態は残るので、対象アカウントでは引き続き「ZIP保存完了」を確認できる。
  try { await chrome.runtime.sendMessage({ type:'SMZ_ACK_ARCHIVE_COMPLETE' }); } catch {}
  try { await chrome.runtime.sendMessage({ type:'SMZ_SYNC_TOOLBAR' }); } catch {}
  render();
  await refresh();
  pollTimer = setInterval(refresh, 800);
})();

window.addEventListener('unload', () => {
  if (pollTimer) clearInterval(pollTimer);
});
