# MyStore Hub – BigSeller sync (Chrome, Manifest V3)

Reads the TK 2 orders from your logged-in BigSeller tab and pushes them to MyStore Hub
(`/api/tiktok?action=bigseller-ingest`), plus the shipping-label PDFs (`bigseller-awb`).
No BigSeller password is stored. Read-only toward BigSeller except for one call: after you
print a label **from MyStore Hub**, it marks that order printed in BigSeller (`confirmLabelPrint`).

Load: chrome://extensions → Developer mode → Load unpacked → this folder. Then open the
extension's options, paste the ingest token (`BIGSELLER_INGEST_TOKEN`), and reload the BigSeller tab.

Tabs synced (see `TABS` in `background.js`): New Orders, In Process, To Pickup, Shipped (last 14 days),
In Cancel. Each order's status comes from the row's `platformState`; rows in In Cancel are flagged as
buyer cancel requests (read-only in MyStore Hub). Labels are fetched only for In Process / To Pickup.
Open orders that appear in none of the tabs are reported in the status line, never changed.
To add a tab, copy `status` / `packState` / `orderBy` from BigSeller's own `pageList.json` request.
