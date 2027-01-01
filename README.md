# Marketly Shipping Simulator

Standalone courier sandbox with a dispatch dashboard, printable parcel labels, automatic checkpoints, a mobile QR and Code 128 scanner, and recipient PIN delivery. Book through the dispatch dashboard. The Marketly checkout, seller dashboard, and buyer dashboard can integrate later.

## Run locally

Use Node.js 22 or newer. From this folder in PowerShell:

~~~powershell
npm ci
Copy-Item .env.example .env
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
~~~

Paste the generated value into `APP_SECRET` in `.env`. Set `OPERATOR_PASSWORD` to a password of at least 12 characters. Run `npm start` and open http://localhost:4100. With `DATABASE_URL` empty, the simulator stores data in a local PostgreSQL-compatible PGlite directory under `.data`. Use one server process with the local database.

## Environment variables

| Name | Value |
| --- | --- |
| `OPERATOR_PASSWORD` | Required. Set your own courier operator password, 12 characters or longer. |
| `APP_SECRET` | Required. Paste your generated random value, at least 32 characters. Keep it stable across restarts and replicas. It signs operator sessions and derives active Delivery PINs. |
| `PUBLIC_BASE_URL` | Local example: `http://localhost:4100`. For scanning with a phone, paste your simulator's public HTTPS origin, for example `https://shipping.example.com`. The URL is encoded in scanner and parcel QR codes. |
| `DATABASE_URL` | Hosted deployment: paste the PostgreSQL connection string from your database provider, such as `postgresql://USER:PASSWORD@HOST:5432/marketly_shipping?sslmode=require`. Use a dedicated database and a role with permission to create the initial tables and indexes. Leave empty for local PGlite. |
| `PORT` | Local default `4100`. On a host, use its injected port or expose `4100`. |
| `DATA_DIR` | Optional local PGlite directory. Defaults to `.data/postgres`. |
| `WEBHOOK_URL` | Optional. Leave empty until the Marketly shipping receiver exists. Then use its HTTPS shipping-specific endpoint. |
| `WEBHOOK_SECRET` | Optional with `WEBHOOK_URL`. Generate a separate random secret of 32 characters or more and configure the same value on the receiver. |

The bundled postal directory requires no API key. Courier accounts, GSTIN, SMS, mapping, and payment API keys are unnecessary for this standalone demo. Keep actual values in `.env` locally and in your host's secret settings when deployed.

## Walk through a shipment

1. In **New shipment**, enter a cart reference and mandatory weight. Leave all dimensions blank to quote by actual weight, or enter all three. Select **Split demo cart** to produce two seller orders. **Create new seller order** creates one order.
2. Select a seller order and **Accept order**. Start packing, print the consolidated pick list, and scan each SKU or EAN. Enter separate bag and seal IDs, then generate the label. The warehouse fixtures use simulated stock and product data.
3. Batch ready shipments from the same seller, pickup PIN and service into a manifest. Scan each AWB, or scan the parcel QR on the mobile courier screen and select **Verify pickup scan**. Open the printed manifest view for the simulator's pickup OTP and confirm handover.
4. In accelerated mode the worker emits successive hub checkpoints about every 3.5 seconds. For delivery, read the code from **Demo recipient link** and enter it on the scan screen. Use **Record failed delivery** on three delivery attempts to start RTO, or **Simulate buyer return** after delivery. At return intake scan the return AWB and original seal. QC pass restores demo stock once.
5. **Webhook log** shows signed HTTP receipts. With no external webhook URL, the worker sends to its own demo receiver over loopback. Set DEMO_WEBHOOK_RECEIVER=false to disable it. Setting WEBHOOK_URL and WEBHOOK_SECRET switches the destination to an external receiver. Marketly integration is a later phase.
6. Acknowledge document scope: The label and manifest print from the browser. The sample invoice shows HSN and a sample tax breakup. Marketly issues the actual GST invoice and handles any applicable signing. The COD badge is a simulation and no payment is collected.

## Deploy

Build from the included Dockerfile or use a Node service with build command `npm ci` and start command `npm start`. Set `NODE_ENV=production`, your HTTPS `PUBLIC_BASE_URL`, and `DATABASE_URL`. Configure `GET /healthz` as the service health check and keep one replica running continuously. The scan and webhook workers run in the server process and recover due work on startup. Use a persistent managed database with backups. HTTPS can terminate at the hosting reverse proxy.

Webhooks are emitted for shipments booked while webhooks are enabled and subsequent scans that occur while enabled. The receiver should verify the hex HMAC-SHA256 signature in `x-shipping-signature` over `<x-shipping-timestamp>.<raw body>`, validate timestamp freshness, and deduplicate by `x-shipping-event-id`. Event payloads include AWB, references, sequence, simulated location, timestamps and status. Delivery uses at-least-once semantics with up to ten attempts per event. After attempts are exhausted, later events can be sent and the failure remains visible in the shipment timeline.

## Postal data

The bundled snapshot contains 19,484 Indian postal PINs imported from a [public mirror of the India Post directory](https://github.com/sathishkvn1/AllIndiaPincodeDirectory/blob/main/all-india-pincode-html-csv-Ver-2026.csv). Data source: Department of Posts, Ministry of Communications, Government of India, [All India Pincode Directory](https://data.gov.in/resource/all-india-pincode-directory-till-last-month), distributed via the Government Open Data License–India. The compact snapshot retains the district, state and delivery-office flag for each PIN.

To refresh it from an India Post-format CSV, run `npm run import:pincodes -- path-to-directory.csv` and restart. Regional sorting sites are named for real localities and represent this simulator's own network. Rate amounts and routing are illustrative.

## Rate API

Authenticated `POST /api/quotes` accepts `originPin`, `destinationPin`, and `weightGrams`. Provide all three of `lengthCm`, `widthCm`, and `heightCm`, or omit them. Each returned service includes `distanceKm`, `distanceSource`, integer-paise price components, and a delivery estimate with earliest/latest dates and day counts. `promiseAt` remains the latest promised date for existing clients.

- Standard uses the [OSRM driving route](https://project-osrm.org/docs/v5.24.0/api/#route-service). Mainland–Northeast lanes use Indian corridor waypoints. Tripura and Mizoram routes also go via Silchar and Guwahati. The first 500 g costs ₹39 plus ₹0.02 per road km, with ₹20 per extra 500 g.
- Express uses offline Haversine distance. Same-state shipments within Manipur, Meghalaya, Mizoram, Nagaland, Sikkim, and Tripura offer Standard only. This simulator rule treats airports without current service as a single gateway and excludes heliports. The first 500 g costs ₹69 plus ₹0.035 per air km, with ₹35 per extra 500 g.
- Rates use whichever is greater, physical weight or volumetric weight (cm³ ÷ 5000 in kg), rounded up to 500 g. Standard dates use the detailed distance brackets. Express uses airport tiers for both endpoints. Dates account for the 2 PM IST handling cutoff, Saturday evening, Sundays, and major holidays. The supplied date range already includes these adjustments.
- The public OSRM endpoint is the default for this non-commercial simulator. It has a per-process request throttle and a bounded, 24-hour in-memory route cache. Use `OSRM_BASE_URL` to point at your own compatible endpoint. If there is no road route or OSRM is unavailable, the API returns an `unavailableServices` reason for Standard and includes Express when the lane allows it. The API does not substitute air distance for a road quote. Route data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright). See the [OSRM demo policy](https://github.com/Project-OSRM/osrm-backend/wiki/Demo-server).
- Coordinates come from the India Post CSV, with [GeoNames](https://download.geonames.org/export/zip/) supplying matching PIN and state coordinates where India Post has none. PINs with neither source of coordinates are rejected for quotes. Refresh with `npm run import:pincodes -- directory.csv IN.txt`. The GeoNames input is optional.
- The default calendar includes Republic Day, Independence Day, and Gandhi Jayanti. Set `INDIA_HOLIDAYS` to additional comma-separated dates in `YYYY-MM-DD` format.

## Verification

Run `npm test` for the quote, shipment, durable checkpoint, QR label, webhook, and PIN delivery checks.

## Marketly pickup agents

Create a separate pickup agent account from a trusted shell connected to the simulator database. Set `PICKUP_AGENT_PASSWORD` in that shell for the command only and clear it afterward. The password must have 12–200 characters.

```sh
node --env-file-if-exists=.env scripts/pickup-agent.mjs set pickup.01 "Pickup Agent"
node --env-file-if-exists=.env scripts/pickup-agent.mjs disable pickup.01
```

Running `set` again updates the account and invalidates its existing sessions. The agent signs in on `/agent`. When the seller hands over the bags, the agent scans the QR shown next to the manifest ID in Marketly. The QR is valid for three minutes. The agent reviews the manifest ID and bag count, then confirms pickup before it expires. Generating a new QR replaces the previous one. Confirmation records pickup for all active bags in that manifest and starts their simulated tracking timelines. The Marketly backend reads the receipt with the existing simulator URL and service token. The agent credentials are separate from the simulator operator password.

## Deploy the checkpoint worker on Render

Run the simulator web service as before, with `RUN_BACKGROUND_WORKER=false` whenever you run a dedicated worker. Create a Render Background Worker from the same repository and branch. For the Docker runtime use Docker Command `npm run worker`. For Node use Build Command `npm ci` and Start Command `npm run worker`.

Give web and worker the same PostgreSQL `DATABASE_URL`, `APP_SECRET`, `WEBHOOK_URL`, and `WEBHOOK_SECRET`. Set `WEBHOOK_URL` to the HTTPS Marketly backend endpoint `/api/webhooks/shipping` and set the matching `SHIPPING_SIMULATOR_WEBHOOK_SECRET` in Marketly. The external webhook sends only Marketly Origin Hub arrival and Out for delivery updates. The web service additionally keeps its existing `OPERATOR_PASSWORD`, `PUBLIC_BASE_URL`, and `SHIPPING_SIMULATOR_API_TOKEN`. The worker requires no operator password or public endpoint.

Check that the worker logs `Shipping checkpoint worker running.` and use the simulator desk to inspect scheduled and recorded scans. Marketly seller tracking shows only recorded events. The detailed route is generated at new handovers. Older shipments retain existing schedules.
