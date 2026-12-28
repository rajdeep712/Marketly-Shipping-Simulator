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

1. Sign in to the dispatch desk. Open **New shipment**, enter an order reference, and use pickup `560001` and destination `110001` to try an interregional lane. **Get rates** shows service prices and promised dates. Weight and dimensions determine the billable slab. Use **Accelerated demo** for scans spaced 3.5 seconds apart or **Real time (IST)** for the pickup cutoff and business-day timetable. Regional sorting facilities and tariffs are simulated.
2. Open the shipment, select **Print label**, and choose a 4×6 paper size or print to PDF. The page includes a parcel QR and Code 128 AWB. Select **Demo recipient link** and open it separately. Treat that bearer link as private demo data. The recipient PIN appears after the out-for-delivery scan.
3. Use **Open on phone** to open the scanner page on a phone that can reach the configured HTTPS origin. Sign in with the operator password on the phone, select **Start rear camera**, allow camera access, and point at the parcel label. You can also scan the parcel QR from the phone's standard camera or type the AWB into the web scanner.
4. Enter the recipient PIN in the courier scanner and tap **Mark delivered**. The dashboard refreshes every three seconds. Five incorrect guesses cause a ten-minute lockout. The recipient PIN becomes unavailable after delivery.
5. Restart the app during a demo to verify recovery. The persisted worker processes overdue scans in shipment order and never completes delivery automatically. When webhooks are enabled, the dashboard shows outgoing event status and retry errors.

The initial standalone flow starts automation when an operator books the parcel. Seller acceptance, packing QC, pickup manifests, RTO/returns, live payments, and live buyer notifications are future integration work. Use synthetic names and addresses in the simulator.

## Deploy

Build from the included Dockerfile or use a Node service with build command `npm ci` and start command `npm start`. Set `NODE_ENV=production`, your HTTPS `PUBLIC_BASE_URL`, and `DATABASE_URL`. Configure `GET /healthz` as the service health check and keep one replica running continuously. The scan and webhook workers run in the server process and recover due work on startup. Use a persistent managed database with backups. HTTPS can terminate at the hosting reverse proxy.

Webhooks are emitted for shipments booked while webhooks are enabled and subsequent scans that occur while enabled. The receiver should verify the hex HMAC-SHA256 signature in `x-shipping-signature` over `<x-shipping-timestamp>.<raw body>`, validate timestamp freshness, and deduplicate by `x-shipping-event-id`. Event payloads include AWB, references, sequence, simulated location, timestamps and status. Delivery uses at-least-once semantics with up to ten attempts per event. After attempts are exhausted, later events can be sent and the failure remains visible in the shipment timeline.

## Postal data

The bundled snapshot contains 19,484 Indian postal PINs imported from a [public mirror of the India Post directory](https://github.com/sathishkvn1/AllIndiaPincodeDirectory/blob/main/all-india-pincode-html-csv-Ver-2026.csv). Data source: Department of Posts, Ministry of Communications, Government of India, [All India Pincode Directory](https://data.gov.in/resource/all-india-pincode-directory-till-last-month), distributed via the Government Open Data License–India. The compact snapshot retains the district, state and delivery-office flag for each PIN.

To refresh it from an India Post-format CSV, run `npm run import:pincodes -- path-to-directory.csv` and restart. Regional sorting sites are named for real localities and represent this simulator's own network. Rate amounts and routing are illustrative.

## Verification

Run `npm test` for the quote, shipment, durable checkpoint, QR label, webhook, and PIN delivery checks.
