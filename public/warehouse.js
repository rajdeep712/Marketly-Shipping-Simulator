export function warehouseControls(shipment, esc) {
  const { awb, status, details: d } = shipment;
  if (!d.warehouse) return '';
  if (d.managedByMarketly && ['NEW', 'CONFIRMED', 'PACKING'].includes(status)) {
    return '<p class="muted">Packing and shipping labels are managed in Marketly.</p>';
  }
  const field = (name, label, value = '') => `<label>${label}<input name="${name}" value="${esc(value)}" autocomplete="off" required></label>`;
  const action = (name, label, fields = '') => `<form data-warehouse="${name}" data-awb="${esc(awb)}">${fields}<button class="secondary">${label}</button></form>`;
  const lines = d.lines.slice().sort((a,b) => (a.bin ?? '').localeCompare(b.bin ?? '') || a.sku.localeCompare(b.sku));
  const rows = lines.map(line => `<li>${esc(line.bin)} · <b>${esc(line.sku)}</b> (${esc(line.variant)}) · ${line.scanned}/${line.quantity} scanned · ${line.stock} demo stock</li>`).join('');
  const canPrint = !['NEW','CONFIRMED','PACKING','CANCELLED'].includes(status);
  let controls = '';
  if (status === 'NEW') controls = action('accept', 'Accept order',
    field('weightGrams', 'Weight (g)', d.parcel.weightGrams)
    + '<label>Cancel SKU(s), if unavailable<input name="cancelSkus" placeholder="Comma-separated SKU codes"></label>');
  if (status === 'CONFIRMED') controls = action('pick', 'Start packing');
  if (status === 'PACKING') controls = action('sku', 'Verify SKU scan', field('code', 'Scan EAN/UPC or SKU'))
    + action('pack', 'Generate label', field('bag', 'Scan tamper-evident bag') + field('seal', 'Scan security seal'));
  if (status === 'READY_TO_SHIP' && !d.managedByMarketly) controls = action('manifest', 'Generate batch manifest', field('awbs', 'AWBs from this seller and service', awb));
  if (status === 'MANIFESTED') controls = action('scan-out', 'Verify parcel handover', field('code', 'Scan parcel AWB'))
    + action('pickup', 'Confirm pickup', field('pin', 'Pickup OTP'));
  if (status === 'OUT_FOR_DELIVERY') controls = action('failed', 'Record failed delivery', field('reason', 'Reason'));
  if (status === 'DELIVERED') controls = action('return', 'Simulate buyer return');
  if (status === 'RETURN_AT_ORIGIN') controls = action('return-qc', 'Save return QC',
    field('code', 'Scan return AWB') + field('seal', 'Scan original seal')
    + '<label>Inspection result<select name="result"><option value="pass">QC pass and restock</option><option value="fail">QC fail</option></select></label>');
  return `<section class="warehouse"><h3>Seller fulfillment demo</h3>
    <p class="muted">${esc(d.sellerReference || 'Demo seller')} ${d.cartReference ? '· ' + esc(d.cartReference) : ''}${d.pickupCode ? ' · Parcel pickup code ' + esc(d.pickupCode) : ''}</p>
    <ul>${rows}</ul>
    ${d.bag ? `<p>Bag ${esc(d.bag)} · Seal ${esc(d.seal)}</p>` : ''}
    ${d.returnQc ? `<p>Return QC: ${esc(d.returnQc)}</p>` : ''}
    <div class="quick-links">
    ${canPrint ? `<a href="/invoice/${awb}" target="_blank" rel="noopener">Demo tax invoice</a>` : ''}
    ${d.manifestId ? `<a href="/manifest/${esc(d.manifestId)}" target="_blank" rel="noopener">Print manifest / pickup OTP</a>` : ''}
    ${d.returnAwb ? `<a href="/label/${awb}?return=1" target="_blank" rel="noopener">Return label ${esc(d.returnAwb)}</a>` : ''}
    </div>${controls}</section>`;
}

export function invoice(shipment, esc, money) {
  const { awb, details: d } = shipment;
  const interstate = d.from.state !== d.to.state;
  const net = d.lines.reduce((sum, line) => sum + line.unitPaise * line.quantity, 0);
  const gst = Math.round(net * 0.18);
  return `<h1>Demo tax invoice</h1><p>Simulation only · No GST registration or legal signature</p>
    <p>Order ${esc(d.orderReference)} · Seller ${esc(d.sellerReference || 'Demo seller')}</p>
    <p>Place of supply: ${esc(d.to.state)} · Seller state: ${esc(d.from.state)}</p>
    <img width="230" src="/api/shipments/${awb}/barcode?order=1" alt="Order reference barcode">
    <table><thead><tr><th>SKU</th><th>HSN</th><th>Qty</th><th>Value</th></tr></thead><tbody>
    ${d.lines.map(line => `<tr><td>${esc(line.sku)}</td><td>${esc(line.hsn)}</td><td>${line.quantity}</td><td>${money(line.quantity * line.unitPaise)}</td></tr>`).join('')}
    </tbody></table><p>${interstate ? 'Illustrative IGST: ' + money(gst)
      : 'Illustrative CGST: ' + money(Math.floor(gst / 2)) + ' · Illustrative SGST: ' + money(Math.ceil(gst / 2))}</p>
    <p>Total ${money(net + gst)}</p>`;
}
