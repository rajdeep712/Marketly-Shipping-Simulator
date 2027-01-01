import { warehouseControls, invoice } from './warehouse.js';
const root = document.querySelector('#app');
const path = location.pathname;
const awbPattern = /^MK[SR][A-F0-9]{12}$/;
const labels = {
  NEW: 'New', CONFIRMED: 'Confirmed', PACKING: 'Packing', READY_TO_SHIP: 'Ready to ship', MANIFESTED: 'Manifested',
  MOTHER_HUB: 'Mother hub', DELIVERY_FAILED: 'Delivery failed', RTO: 'RTO', RETURN_REQUESTED: 'Return requested',
  RETURN_AT_ORIGIN: 'Return at origin', RETURNED: 'Returned', CANCELLED: 'Cancelled',
  BOOKED: 'Booked', PICKED_UP: 'Picked up', ORIGIN_HUB: 'Origin hub', LINEHAUL: 'In transit', IN_TRANSIT: 'In transit',
  DESTINATION_HUB: 'Destination hub', OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered'
};
const formatDate = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short'
});
const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const time = value => value ? formatDate.format(new Date(value)) + ' IST' : '—';
const money = value => currency.format(value / 100);
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[ch]));
const pill = status => '<span class="pill ' + esc(status.toLowerCase()) + '">' + esc(labels[status] || status) + '</span>';
let poller;
let controls;

async function api(url, data) {
  const response = await fetch(url, data === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error);
    error.status = response.status;
    throw error;
  }
  return result;
}

function notice(element, message, kind = 'error') {
  element.textContent = message;
  element.className = 'notice ' + kind;
  element.hidden = !message;
}

function stopCamera() {
  controls?.stop();
  controls = null;
}

function stopPolling() {
  clearInterval(poller);
}

function shell(content, active = '', signedIn = true) {
  root.innerHTML = `
    <header class="topbar">
      <a class="brand" href="/"><span class="brand-mark" aria-hidden="true">M</span><span>Marketly Shipping</span></a>
      ${signedIn ? `<nav aria-label="Courier">
        <a href="/" ${active === 'desk' ? 'aria-current="page"' : ''}>Dispatch</a>
        <a href="/scan" ${active === 'scan' ? 'aria-current="page"' : ''}>Courier scanner</a>
      </nav><button id="logout" class="subtle">Sign out</button>` : ''}
    </header>${content}`;
  document.querySelector('#logout')?.addEventListener('click', async event => {
    try {
      await api('/api/logout', {});
      stopPolling();
      stopCamera();
      showLogin();
    } catch (error) {
      event.currentTarget.textContent = 'Retry sign out';
    }
  });
}

function showLogin() {
  shell(`<main class="narrow"><section class="panel auth">
    <p class="eyebrow">Courier sandbox</p><h1>Operator sign-in</h1>
    <form id="login"><label>Operator password<input name="password" type="password" autocomplete="current-password" required></label>
    <p class="notice" role="status" hidden></p><button class="primary">Sign in</button></form>
    <p class="quick-links"><a href="/agent">Pickup agent sign-in</a></p>
  </section></main>`, '', false);
  document.querySelector('#login').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      await api('/api/login', Object.fromEntries(new FormData(form)));
      await boot();
    } catch (error) {
      notice(form.querySelector('.notice'), error.message);
    }
  });
}

function bookingForm() {
  return `
    <dialog id="booking"><form id="book">
      <header class="dialog-title"><h2>Book a shipment</h2><button type="button" class="subtle close" aria-label="Close">×</button></header>
      <div class="fields">
        <label>Order reference<input name="orderReference" required maxlength="120"></label>
        <label>Seller reference<input name="sellerReference" maxlength="120"></label>
        <label>Pickup pincode<input name="originPin" value="560001" inputmode="numeric" pattern="[0-9]{6}" required></label>
        <label>Delivery pincode<input name="destinationPin" value="110001" inputmode="numeric" pattern="[0-9]{6}" required></label>
        <label>Weight (g)<input type="number" name="weightGrams" value="500" min="1" max="30000" required></label>
        <label>Recipient name<input name="recipientName" maxlength="120"></label><label>Recipient phone (optional)<input name="recipientPhone" inputmode="numeric" pattern="[0-9]{10}"></label>
        <div class="dimensions"><label>Length (cm)<input type="number" name="lengthCm" min="0.1" max="120" step="0.1"></label>
        <label>Width (cm)<input type="number" name="widthCm" min="0.1" max="120" step="0.1"></label>
        <label>Height (cm)<input type="number" name="heightCm" min="0.1" max="120" step="0.1"></label></div>
        <label>Pickup / RTO address<input name="originAddress" maxlength="220"></label>
        <label>Delivery address<input name="destinationAddress" maxlength="220"></label>
        <label>Payment (simulated)<select name="payment"><option>PREPAID</option><option>COD</option></select></label><label>Service<select name="service"><option value="standard">Standard</option><option value="express">Express</option></select></label>
        <label>Simulation clock<select name="mode"><option value="demo">Accelerated demo</option><option value="real-time">Real time (IST)</option></select></label>
        <label>Delivery scenario<select name="outcome"><option value="typical">Typical mix</option><option value="early">Early</option><option value="on-time">On time</option><option value="late">Delayed</option></select></label>
      </div>
      <div id="quote-result" class="quote-result" aria-live="polite"></div>
      <p class="notice" role="status" hidden></p>
      <div class="form-actions"><button type="button" id="quote" class="secondary">Get rates</button><button class="secondary" name="split" value="1">Split demo cart</button><button class="primary">Create new seller order</button></div>
    </form></dialog>`;
}

function readBooking(form) {
  const data = Object.fromEntries(new FormData(form));
  for (const key of ['weightGrams', 'lengthCm', 'widthCm', 'heightCm']) data[key] = data[key] === '' ? undefined : Number(data[key]);
  return data;
}

async function dashboard(directorySize) {
  shell(`<main class="desk">
    <section class="intro"><div><p class="eyebrow">Courier sandbox</p><h1>Dispatch desk</h1>
      <p class="muted">Monitor simulated shipments across India.</p></div>
      <div class="actions"><a href="/pick-list" target="_blank" rel="noopener">Print pick list</a><a href="/api/webhook-log" target="_blank" rel="noopener">Webhook log</a><button class="secondary" id="phone">Open on phone</button><button class="primary" id="new">+ New shipment</button></div>
    </section>
    <section class="metrics" id="metrics" aria-label="Shipment counts"></section>
    <div class="workspace">
      <section class="panel queue"><div class="section-head"><h2>Shipments</h2><small>${directorySize.toLocaleString('en-IN')} postal PINs</small></div>
        <div class="filters"><input id="search" type="search" placeholder="Search AWB or order reference" aria-label="Search AWB or order reference">
        <select id="filter" aria-label="Filter by status"><option value="">All statuses</option>${Object.entries(labels).map(([key, label]) => `<option value="${key}">${label}</option>`).join('')}</select></div>
        <p id="desk-error" class="notice" role="status" hidden></p>
        <div class="table-scroll"><table><thead><tr><th>Air waybill</th><th>Route</th><th>Status</th></tr></thead><tbody id="rows"></tbody></table></div>
      </section>
      <aside class="panel detail" id="detail"><div class="empty">Select a shipment to see its scan history.</div></aside>
    </div>
  </main>
  ${bookingForm()}
  <dialog id="phone-dialog"><header class="dialog-title"><h2>Open courier scanner</h2><button type="button" class="subtle close" aria-label="Close">×</button></header>
    <section class="phone-dialog"><img src="/api/scanner-qr" width="200" height="200" alt="QR link to the mobile courier scanner">
    <p>Scan with your phone camera, then sign in on your phone. Camera scanning requires the public HTTPS URL.</p></section>
  </dialog>`, 'desk');

  const list = document.querySelector('#rows');
  const detail = document.querySelector('#detail');
  const search = document.querySelector('#search');
  const filter = document.querySelector('#filter');
  const errorBox = document.querySelector('#desk-error');
  let selected = new URLSearchParams(location.search).get('awb');
  let refreshId = 0;
  let lastDetail = '';
  let warehouseBusy = false;

  async function refresh() {
    const current = ++refreshId;
    const params = new URLSearchParams({ search: search.value, status: filter.value });
    try {
      const { rows, totals } = await api('/api/shipments?' + params);
      if (current !== refreshId) return;
      notice(errorBox, '');
      const counts = Object.fromEntries(totals.map(item => [item.status, item.count]));
      const inTransit = ['PICKED_UP', 'ORIGIN_HUB', 'LINEHAUL', 'IN_TRANSIT', 'MOTHER_HUB', 'DESTINATION_HUB']
        .reduce((sum, status) => sum + (counts[status] || 0), 0);
      document.querySelector('#metrics').innerHTML = [
        ['Total shipments', totals.reduce((sum, item) => sum + item.count, 0)],
        ['In transit', inTransit], ['Out for delivery', counts.OUT_FOR_DELIVERY || 0], ['Delivered', counts.DELIVERED || 0]
      ].map(([label, count]) => `<div class="metric"><span>${label}</span><strong>${count}</strong></div>`).join('');

      const html = rows.map(({ awb, reference = awb, details, status }) => `<tr class="${selected === reference ? 'selected' : ''}">
        <td><a href="/?awb=${esc(reference)}" data-awb="${esc(reference)}">${esc(awb ?? "-")}</a><small>${esc(details.orderReference)}</small></td>
        <td>${details.from && details.to ? esc(details.from.district) + " → " + esc(details.to.district) : "-"}<small>${esc(details.service)}</small></td>
        <td>${pill(status)}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">No shipments match this view.</td></tr>';
      if (list.dataset.html !== html) {
        list.innerHTML = html;
        list.dataset.html = html;
      }
      if (!selected) return;
      const shipment = await api('/api/shipments/' + encodeURIComponent(selected));
      if (current !== refreshId) return;
      const snapshot = JSON.stringify(shipment);
      if (snapshot !== lastDetail && !(detail.dataset.awb === selected && detail.contains(document.activeElement) && document.activeElement.matches('input, select'))) {
        const drafts = new Map();
        if (detail.dataset.awb === selected) {
          for (const form of detail.querySelectorAll('form[data-warehouse]')) {
            drafts.set(form.dataset.warehouse, new FormData(form));
          }
        }
        detail.dataset.awb = selected;
        detail.innerHTML = shipmentDetail(shipment);
        for (const form of detail.querySelectorAll('form[data-warehouse]')) {
          for (const [name, value] of drafts.get(form.dataset.warehouse) || []) {
            if (form.elements.namedItem(name)) form.elements.namedItem(name).value = value;
          }
        }
        lastDetail = snapshot;
      }
    } catch (error) {
      if (current !== refreshId) return;
      if (error.status === 401) {
        stopPolling();
        showLogin();
      } else notice(errorBox, error.message);
    }
  }

  list.addEventListener('click', event => {
    const link = event.target.closest('[data-awb]');
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    selected = link.dataset.awb;
    history.replaceState(null, '', link.href);
    refresh();
  });
  search.addEventListener('input', refresh);
  filter.addEventListener('change', refresh);
  const booking = document.querySelector('#booking');
  const phone = document.querySelector('#phone-dialog');
  document.querySelector('#phone').onclick = () => phone.showModal();
  document.querySelector('#new').onclick = () => booking.showModal();
  for (const dialog of [phone, booking]) dialog.querySelector('.close').onclick = () => dialog.close();
  const form = document.querySelector('#book');
  const formNotice = form.querySelector('.notice');
  const quoteResult = document.querySelector('#quote-result');
  form.addEventListener('input', () => { quoteResult.replaceChildren(); });
  document.querySelector('#quote').onclick = async () => {
    const data = readBooking(form);
    try {
      const result = await api('/api/quotes', data);
      if (JSON.stringify(data) !== JSON.stringify(readBooking(form))) return;
      notice(formNotice, '');
      quoteResult.innerHTML = `<p>${esc(result.from.district)} → ${esc(result.to.district)} · ${result.chargeableGrams} g billed</p>
        ${result.rates.map(rate => `<p><strong>${esc(rate.service)}</strong> · ${money(rate.amountPaise)} · ${time(rate.promiseAt)}</p>`).join('')}`;
    } catch (error) {
      notice(formNotice, error.message);
    }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    try {
      const data = { ...readBooking(form), warehouse: true };
      const result = await api(button.name === 'split' ? '/api/demo-cart' : '/api/shipments', data);
      const awb = result.awb || result.awbs[0];
      booking.close();
      form.reset();
      quoteResult.replaceChildren();
      notice(formNotice, '');
      selected = awb;
      history.replaceState(null, '', '/?awb=' + awb);
      await refresh();
    } catch (error) {
      notice(formNotice, error.message);
    } finally {
      button.disabled = false;
    }
  };
  detail.addEventListener('submit', async event => {
    const form = event.target.closest('form[data-warehouse]');
    if (!form) return;
    event.preventDefault();
    const { warehouse: action, awb } = form.dataset;
    if (warehouseBusy) return;
    warehouseBusy = true;
    const data = Object.fromEntries(new FormData(form));
    if (data.weightGrams) data.weightGrams = Number(data.weightGrams);
    if (data.cancelSkus) data.cancelSkus = data.cancelSkus.split(',');
    const button = event.submitter;
    button.disabled = true;
    try {
      let result;
      if (action === 'manifest') {
        result = await api('/api/manifests', { awbs: data.awbs.trim().toUpperCase().split(/[ ,]+/) });
      } else if (action === 'pickup') {
        const shipment = await api('/api/shipments/' + awb);
        result = await api('/api/manifests/' + shipment.details.manifestId + '/pickup', data);
      } else result = await api('/api/shipments/' + awb + '/warehouse/' + action, data);
      selected = result.awb || awb;
      history.replaceState(null, '', '/?awb=' + selected);
      lastDetail = '';
      form.reset();
      document.activeElement?.blur();
      await refresh();
    } catch (error) {
      const existing = form.querySelector('.notice') || form.appendChild(document.createElement('p'));
      existing.role = 'status';
      notice(existing, error.message);
    } finally {
      warehouseBusy = false;
      button.disabled = false;
    }
  });
  await refresh();
  poller = setInterval(() => { if (!warehouseBusy) refresh(); }, 3000);
}

function shipmentDetail({ awb, status, details, recipient_token: token, scans }) {
  if (status === 'CANCELLED' && !awb) {
    return `<div class="section-head"><h2>${esc(details.orderReference)}</h2>${pill(status)}</div>`;
  }
  return `<div class="section-head"><h2>${esc(awb)}</h2>${pill(status)}</div>
    <p class="route">${esc(details.from.district)} <span>→</span> ${esc(details.to.district)}</p>
    <p class="muted">${esc(details.orderReference)} · ${esc(details.service)} · ${money(details.amountPaise)} · ${details.chargeableGrams} g</p>
    <div class="dates"><div><small>Original promise</small><strong>${time(details.promisedAt)}</strong></div>
      <div><small>${details.mode === 'demo' ? 'Demo ETA' : 'Current ETA'}</small><strong>${time(details.eta)}</strong></div></div>
    ${!details.warehouse || !['NEW','CONFIRMED','PACKING','CANCELLED'].includes(status) ? `<div class="quick-links"><a href="/label/${esc(awb)}" target="_blank" rel="noopener">Print label</a>
      <a href="/recipient/${esc(token)}" target="_blank" rel="noopener">Demo recipient link</a>
      <a href="/scan?awb=${esc(awb)}">Courier view</a></div>` : ''}
    ${warehouseControls({ awb, status, details }, esc)}
    <h3>Tracking timeline</h3>
    <ol class="timeline">${scans.slice().reverse().map(scan => `
      <li class="${scan.occurred_at ? 'recorded' : ''}">
        <strong>${esc(labels[scan.status] || scan.status)}${scan.activity ? ' · ' + esc(scan.activity === 'ARRIVED' ? 'Arrived' : scan.activity === 'DISPATCHED' ? 'Dispatched' : 'En route') : ''}</strong><span>${esc(scan.location)}</span>
        <small>${scan.occurred_at ? '' : 'Scheduled · '}${time(scan.occurred_at || scan.due_at)}</small>
        ${scan.webhook_attempts === null ? '' : `<small class="${scan.webhook_error ? 'webhook-error' : ''}">Webhook · ${scan.webhook_sent_at
          ? 'sent' : scan.webhook_error ? (scan.webhook_attempts >= 10 ? 'failed · ' : 'retry · ') + esc(scan.webhook_error) : 'queued'}</small>`}
      </li>`).join('')}</ol>`;
}

function decodedAwb(value) {
  const cleaned = String(value).trim();
  if (awbPattern.test(cleaned.toUpperCase())) return cleaned.toUpperCase();
  if (cleaned.startsWith('{') && cleaned.length <= 1024) {
    try {
      const value = JSON.parse(cleaned);
      if (typeof value?.awb === 'string' && awbPattern.test(value.awb.toUpperCase())) return value.awb.toUpperCase();
    } catch { return null; }
  }
  try {
    const url = new URL(cleaned);
    const awb = url.searchParams.get('awb')?.toUpperCase();
    if (['http:', 'https:'].includes(url.protocol) && url.pathname === '/scan' && awbPattern.test(awb)) return awb;
  } catch {
    return null;
  }
  return null;
}

function loadDecoder() {
  if (window.ZXingBrowser) return Promise.resolve(window.ZXingBrowser);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/vendor/zxing.js';
    script.onload = () => resolve(window.ZXingBrowser);
    script.onerror = () => reject(new Error('Camera reader could not load.'));
    document.head.append(script);
  });
}

async function scannerPage() {
  shell(`<main class="narrow scan-page"><section class="panel">
    <p class="eyebrow">Courier scanner</p><h1>Confirm delivery</h1>
    <p class="muted">Scan the parcel label or enter its AWB.</p>
    <video id="camera-preview" muted playsinline hidden></video>
    <button id="camera" class="primary" type="button">Start rear camera</button>
    <form id="find"><label>Air waybill<input name="awb" placeholder="MKS…" required autocomplete="off" autocapitalize="characters"></label>
    <button class="secondary">Find shipment</button></form>
    <p id="scan-notice" class="notice" role="status" hidden></p>
    <div id="delivery"></div>
  </section></main>`, 'scan');
  const preview = document.querySelector('#camera-preview');
  const camera = document.querySelector('#camera');
  const form = document.querySelector('#find');
  const errorBox = document.querySelector('#scan-notice');
  const delivery = document.querySelector('#delivery');
  let resultCounter = 0;
  let scanned = false;

  function closeCamera() {
    stopCamera();
    preview.hidden = true;
    camera.textContent = 'Start rear camera';
  }

  async function lookup(value) {
    const current = ++resultCounter;
    const awb = decodedAwb(value);
    delivery.replaceChildren();
    if (!awb) return notice(errorBox, 'Scan a Marketly parcel QR or enter its AWB.');
    form.elements.awb.value = awb;
    notice(errorBox, '');
    try {
      const shipmentAwb = awb.startsWith('MKR') ? (await api('/api/returns/' + awb)).awb : awb;
      const { status, details } = await api('/api/shipments/' + shipmentAwb);
      if (current !== resultCounter || !delivery.isConnected) return;
      delivery.innerHTML = `<section class="delivery-card"><div class="section-head"><h2>${esc(awb)}</h2>${pill(status)}</div>
        <p>${esc(details.recipientName)} · ${esc(details.to.district)} ${esc(details.to.pin)}</p>
        ${status === 'OUT_FOR_DELIVERY' ? `<form id="deliver">
          <label>Recipient’s Delivery PIN<input name="pin" inputmode="numeric" autocomplete="off" maxlength="6" pattern="[0-9]{6}" required></label>
          <button class="primary">Mark delivered</button></form>`
          : status === 'MANIFESTED' ? '<button class="primary" id="courier-scan-out">Verify pickup scan</button>' : status === 'RETURN_AT_ORIGIN' ? '<p>Open the <a href="/?awb=' + shipmentAwb + '">warehouse QC view</a> to inspect the return.</p>' : status === 'DELIVERED' ? '<p>Delivery has been recorded.</p>' : '<p>Delivery confirmation opens after the last-mile dispatch scan.</p>'}</section>`;
      document.querySelector('#courier-scan-out')?.addEventListener('click', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          await api('/api/shipments/' + shipmentAwb + '/warehouse/scan-out', { code: awb });
          notice(errorBox, 'Parcel verified on the pickup manifest.', 'success');
        } catch (error) {
          notice(errorBox, error.message);
          button.disabled = false;
        }
      });
      document.querySelector('#deliver')?.addEventListener('submit', async event => {
        event.preventDefault();
        const button = event.submitter;
        button.disabled = true;
        try {
          await api('/api/shipments/' + awb + '/deliver', { pin: event.currentTarget.elements.pin.value });
          await lookup(awb);
          notice(errorBox, 'Delivery confirmed.', 'success');
        } catch (error) {
          notice(errorBox, error.message);
          button.disabled = false;
        }
      });
    } catch (error) {
      if (current === resultCounter) notice(errorBox, error.message);
    }
  }

  camera.onclick = async () => {
    if (controls) return closeCamera();
    if (!navigator.mediaDevices?.getUserMedia) {
      return notice(errorBox, 'Open the scanner on HTTPS for camera access. You can also enter the AWB.');
    }
    camera.disabled = true;
    scanned = false;
    notice(errorBox, '');
    try {
      const { BrowserMultiFormatReader } = await loadDecoder();
      preview.hidden = false;
      const reader = new BrowserMultiFormatReader();
      const streamControls = await reader.decodeFromConstraints({
        video: { facingMode: { ideal: 'environment' } }, audio: false
      }, preview, result => {
        if (!result || scanned) return;
        const awb = decodedAwb(result.getText());
        if (!awb) return notice(errorBox, 'This code does not identify a Marketly parcel.');
        scanned = true;
        closeCamera();
        lookup(awb);
      });
      if (scanned || !preview.isConnected || document.hidden) streamControls.stop();
      else {
        controls = streamControls;
        camera.textContent = 'Stop camera';
      }
    } catch {
      closeCamera();
      notice(errorBox, 'Could not open the camera. Check camera permission or enter the AWB.');
    } finally {
      camera.disabled = false;
    }
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden) closeCamera(); });
  form.onsubmit = event => {
    event.preventDefault();
    closeCamera();
    lookup(form.elements.awb.value);
  };
  const initial = new URLSearchParams(location.search).get('awb');
  if (initial) await lookup(initial);
}

async function recipientPage() {
  shell(`<main class="narrow"><section class="panel auth">
    <p class="eyebrow">Demo recipient</p><h1>Delivery PIN</h1><div id="recipient"></div>
  </section></main>`, '', false);
  const content = document.querySelector('#recipient');
  async function update() {
    try {
      const data = await api('/api' + path);
      content.innerHTML = `<p>${esc(data.awb)} · ${pill(data.status)}</p>
        ${data.pin ? `<p>Share this code with the courier when the parcel arrives.</p><strong class="pin">${esc(data.pin)}</strong>`
          : data.status === 'DELIVERED' ? '<p>This parcel has been delivered.</p>'
          : '<p>Your PIN will appear when the parcel is out for delivery.</p>'}`;
      if (data.status === 'DELIVERED') stopPolling();
    } catch (error) {
      content.textContent = error.message;
    }
  }
  poller = setInterval(update, 3000);
  await update();
}

async function labelPage() {
  const awb = path.split('/').at(-1).toUpperCase();
  if (!awbPattern.test(awb)) throw new Error('Invalid AWB.');
  const { details, status } = await api('/api/shipments/' + awb);
  if (['NEW','CONFIRMED','PACKING','CANCELLED'].includes(status)) throw new Error('Finish packing to print the label.');
  const returning = new URLSearchParams(location.search).has('return');
  const labelAwb = returning ? details.returnAwb : awb;
  const suffix = returning ? '?return=1' : '';
  if (!labelAwb) throw new Error('No return label is available.');
  root.innerHTML = `<main class="label-view">
    <section class="label">
      <header><h1>Marketly Shipping</h1><p>SIMULATED LABEL · ${esc(details.routingCode)}</p></header>
      <p><strong>${esc(details.service.toUpperCase())}</strong> · ${details.chargeableGrams} g · ${returning ? 'RETURN' : details.payment === 'COD' ? 'COD ' + money(details.lines.reduce((sum, line) => sum + line.unitPaise * line.quantity, 0)) : 'PREPAID'}</p>
      <div class="barcode"><img src="/api/shipments/${awb}/barcode${suffix}" alt="Code 128 barcode for ${labelAwb}"><strong>${esc(labelAwb)}</strong></div>
      <div class="label-address"><strong>Deliver to</strong><br>${esc(returning ? details.sellerReference : details.recipientName)}<br>
        ${esc(returning ? details.originAddress : details.destinationAddress)}<br>${esc((returning ? details.from : details.to).district)}, ${esc((returning ? details.from : details.to).state)} ${esc((returning ? details.from : details.to).pin)}
        ${!returning && details.maskedPhone ? "<br>" + esc(details.maskedPhone) : ""}</div>
      <div class="label-address"><strong>Return to origin</strong><br>${esc(details.originAddress)}<br>
        ${esc(details.from.district)}, ${esc(details.from.state)} ${esc(details.from.pin)}</div>
      <div class="label-footer"><img src="/api/shipments/${awb}/qr${suffix}" alt="Shipment QR"><p>ORDER<br><strong>${esc(details.orderReference)}</strong></p></div>
    </section><button id="print" class="primary">Print 4×6 label</button>
  </main>`;
  document.querySelector('#print').onclick = () => window.print();
}

async function warehousePrint() {
  const ref = path.split('/').at(-1);
  let content;
  if (path.startsWith('/invoice/')) {
    const shipment = await api('/api/shipments/' + ref);
    if (['NEW','CONFIRMED','PACKING','CANCELLED'].includes(shipment.status)) throw new Error('Finish packing before printing.');
    content = invoice(shipment, esc, money);
  } else if (path.startsWith('/manifest/')) {
    const manifest = await api('/api/manifests/' + ref);
    content = '<h1>Pickup manifest</h1><p>' + esc(manifest.id) + '</p><img src="/api/manifests/'
      + esc(manifest.id) + '/barcode" alt="Manifest Code 128 barcode"><ul>'
      + manifest.awbs.map(awb => '<li>' + esc(awb) + '</li>').join('') + '</ul>'
      + (manifest.pickupCode ? '<p class="screen-only">Demo courier pickup OTP: <b>' + esc(manifest.pickupCode) + '</b></p>' : '');
  } else {
    const { rows } = await api('/api/shipments?status=PACKING');
    const lines = rows.flatMap(row => (row.details.lines || []).map(line => ({ ...line, awb: row.awb })))
      .sort((a,b) => a.bin.localeCompare(b.bin) || a.sku.localeCompare(b.sku));
    content = '<h1>Consolidated pick list</h1><ol>' + lines.map(line => '<li>' + esc(line.bin) + ' · '
      + esc(line.sku) + ' · ' + esc(line.variant) + ' · Qty ' + line.quantity + ' · ' + esc(line.awb) + '</li>').join('')
      + '</ol>' + (!lines.length ? '<p>No shipments are in packing.</p>' : '');
  }
  root.innerHTML = '<main class="narrow document-print"><section class="panel">' + content
    + '<button class="primary screen-only" id="print">Print</button></section></main>';
  document.querySelector('#print').onclick = () => window.print();
}

async function boot() {
  stopPolling();
  if (path.startsWith('/recipient/')) return recipientPage();
  const session = await api('/api/session');
  if (!session.authenticated) return showLogin();
  if (path === '/scan') return scannerPage();
  if (path.startsWith('/label/')) return labelPage();
  if (path === '/pick-list' || /^\/(manifest|invoice)\//.test(path)) return warehousePrint();
  return dashboard(session.directorySize);
}

window.addEventListener('pagehide', () => { stopCamera(); stopPolling(); });
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
boot().catch(error => {
  shell('<main class="narrow"><section class="panel"><h1>Unable to open the simulator</h1><p role="status"></p></section></main>', '', false);
  document.querySelector('main p').textContent = error.message;
});
