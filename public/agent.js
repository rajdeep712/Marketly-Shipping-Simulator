const byId = id => document.getElementById(id);
const form = byId('login');
const video = byId('preview');
function message(text) { byId('status').textContent = text; }
let controls, cameraAttempt = 0, pending;

function clearReview() {
  pending = undefined;
  byId('review').hidden = true;
  byId('scan').hidden = false;
}

function showReceipt(receipt) {
  clearReview();
  message(receipt.id + ' picked up · ' + receipt.awbs.length + ' bags · ' +
    new Date(receipt.pickedUpAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST');
}

async function api(path, body) {
  const response = await fetch('/api/agent/' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error);
  return payload;
}

function stop() {
  cameraAttempt++;
  controls?.stop();
  controls = undefined;
  video.hidden = true;
  byId('scan').hidden = false;
  byId('stop').hidden = true;
}

function show(agent) {
  form.hidden = Boolean(agent);
  byId('pickup').hidden = !agent;
  byId('agent').textContent = agent ? agent.name + ' · ' + agent.id : '';
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  event.submitter.disabled = true;
  try {
    const { agent } = await api('login', Object.fromEntries(new FormData(form)));
    form.reset();
    show(agent);
    message('');
  } catch (error) { message(error.message); }
  finally { event.submitter.disabled = false; }
});

byId('logout').addEventListener('click', async () => {
  stop();
  clearReview();
  try { await api('logout', {}); show(null); message('Signed out.'); }
  catch (error) { message(error.message); }
});
byId('stop').addEventListener('click', () => { stop(); message('Camera stopped.'); });
byId('rescan').addEventListener('click', () => {
  clearReview();
  byId('scan').click();
});
byId('confirm').addEventListener('click', async () => {
  if (!pending) return;
  byId('confirm').disabled = true;
  byId('rescan').disabled = true;
  byId('logout').disabled = true;
  message('Recording pickup…');
  try {
    showReceipt(await api('pickup', pending));
  } catch (error) {
    message(error.message);
  } finally {
    byId('confirm').disabled = false;
    byId('rescan').disabled = false;
    byId('logout').disabled = false;
  }
});
byId('scan').addEventListener('click', async () => {
  const attempt = ++cameraAttempt;
  byId('scan').hidden = true;
  byId('stop').hidden = false;
  video.hidden = false;
  message('Opening camera…');
  const reader = new ZXingBrowser.BrowserQRCodeReader(undefined, { delayBetweenScanAttempts: 80 });
  try {
    const started = await reader.decodeFromConstraints({
      audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }
    }, video, async result => {
      if (!result || attempt !== cameraAttempt) return;
      const code = result.getText();
      if (!/^MKM[A-F0-9]{12}\.[a-f0-9]{64}$/.test(code)) return;
      stop();
      byId('scan').disabled = true;
      byId('logout').disabled = true;
      message('Checking manifest…');
      try {
        const preview = await api('pickup-preview', { code });
        if (preview.receipt) {
          showReceipt(preview.receipt);
          return;
        }
        pending = { code, bagCount: preview.bagCount };
        byId('manifest-summary').textContent = preview.id + ' · ' + preview.bagCount + (preview.bagCount === 1 ? ' bag' : ' bags');
        byId('review').hidden = false;
        byId('scan').hidden = true;
        message('Ready to confirm pickup.');
      } catch (error) { message(error.message); }
      finally { byId('scan').disabled = false; byId('logout').disabled = false; }
    });
    if (attempt !== cameraAttempt) started.stop();
    else { controls = started; message('Aim at the seller’s handover QR.'); }
  } catch {
    if (attempt === cameraAttempt) { stop(); message('Camera unavailable. Open via HTTPS and allow camera access.'); }
  }
});
window.addEventListener('pagehide', stop);
api('session').then(({ agent }) => show(agent)).catch(error => { show(null); message(error.message); });
