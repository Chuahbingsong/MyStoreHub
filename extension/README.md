# MyStore Hub – BigSeller sync (Chrome, Manifest V3)

Reads the TK 2 orders from your logged-in BigSeller tab and pushes them to MyStore Hub
(`/api/tiktok?action=bigseller-ingest`), plus the shipping-label PDFs (`bigseller-awb`).
No BigSeller password is stored. Read-only toward BigSeller except for one call: after you
print a label **from MyStore Hub**, it marks that order printed in BigSeller (`confirmLabelPrint`).

Load: chrome://extensions → Developer mode → Load unpacked → this folder. Then open the
extension's options, paste the ingest token (`BIGSELLER_INGEST_TOKEN`), and reload the BigSeller tab.

Adding more BigSeller tabs (shipped / completed …): add `{ status, packState }` entries to `TABS`
in `background.js`, copied from BigSeller's own `pageList.json` request for that tab.
