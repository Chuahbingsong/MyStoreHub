/* global chrome */
// Runs inside the logged-in www.bigseller.com tab, so every request below is
// same-origin and carries BigSeller's own session cookies — no password or
// token is ever read, stored or sent anywhere. It only answers messages from
// background.js. READ-ONLY by design: nothing here arranges shipment, marks an
// order printed or edits anything, except the explicit "bs-confirm" message,
// which background.js sends only after MyStore Hub reports a real print.
(() => {
  if (window.__mshBigSellerLoaded) return;
  window.__mshBigSellerLoaded = true;

  const API = '/api/v1';

  // Request body of BigSeller's own order-list call (copied from its Network
  // tab). Every key is sent as BigSeller's page sends it; only the ones
  // overridden in listPage() change.
  const LIST_TEMPLATE = {
    allOrder: false, applyCancel: null, beginDate: '', blacklist: '', cancelLabelProcess: '',
    cancelReasonJsonStr: null, cancelTimeTimeout: '', crossBorder: '', currentShopPlatform: null,
    customerLevelIdList: [], days: '', desc: 1, distributorCode: null, dropshipper: null, endDate: '',
    estimatedProfit: null, failType: null, firstShipped: null, fulfillmentType: null,
    hasBlacklistCloud: '', hasDeducted: null, hasLable: null, hasRemark: null, hasRemarkList: [],
    historyOrder: 0, inCancelBeforeStatus: null, inquireType: 2, invoiceMark: null, isBreakPrice: '',
    isPreOrder: null, isWarehouseBack: null, lableIds: null, logisticsServices: null, markException: '',
    onlineRefundStatus: null, orderBy: 'paidTime', packState: '3', packageTypes: null, pageNo: 1,
    pageWarehouseIds: null, payType: '', paymentMethod: null, paymentType: null, platformOrderType: null,
    platformStatus: null, preShip: null, printCollectMark: null, printLabelMark: null,
    printPickListMark: null, printRange: [], printShipLabelMark: null, printSign: null, printStatus: null,
    priorityDelivery: null, priorityProcess: null, priorityValue: null, promotionType: null,
    quickOrder: null, replaceGoodsFlag: '', returnType: null, riskBuyerMark: '', salespersonIdList: [],
    sampleOrder: null, scanPictures: null, searchContent: null, searchType: 'tackingNo',
    selectedShipList: null, shipConfigType: null, shipProviderId: null, shippedType: '',
    shopGroup: null, shopId: null, showLogisticsArr: 0, showStoreArr: 0, skuSize: null, skuType: null,
    splitCombineType: null, status: 'processing', storePickUp: null, supplierCode: null, timeType: 1,
    transferReviewStatus: null, transferStatusList: null, virtualProductFilterType: 0, wareType: null,
    warehouseIdList: null, waveSearchType: null,
  };

  const NOT_LOGGED_IN = (msg) =>
    msg ? `BigSeller: ${msg} — not logged in? Refresh the BigSeller tab and log in` : 'BigSeller not logged in — refresh the BigSeller tab and log in';

  async function call(path, init) {
    const res = await fetch(API + path, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json, text/plain, */*', ...(init.headers || {}) },
      ...init,
    });
    if (res.status === 401 || res.status === 403) throw new Error(`BigSeller refused the request (HTTP ${res.status}) — are you logged in?`);
    if (!res.ok) throw new Error(`BigSeller HTTP ${res.status} on ${path.split('?')[0]}`);
    let json;
    try {
      json = await res.json();
    } catch {
      throw new Error('BigSeller did not return JSON — are you logged in?');
    }
    if (!json || json.code !== 0) throw new Error(NOT_LOGGED_IN(json?.msg));
    return json.data;
  }

  const form = (obj) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: new URLSearchParams(obj).toString(),
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Pages of one tab, narrowed to a shop by BigSeller itself. `maxAgeDays`
  // (shipped tab) stops paging once the list, sorted newest-first by `orderBy`,
  // is older than the cutoff, so the whole history isn't pulled every cycle.
  // Returns { rows, truncated }: truncated = stopped at the page cap with more
  // pages left, so the caller must not conclude "order X isn't in this tab".
  async function listOrders({ status, packState, orderBy, shopId, maxAgeDays, maxPages }) {
    const cutoff = maxAgeDays ? Date.now() - maxAgeDays * 86400000 : null;
    const pageCap = maxPages || 20;
    const rows = [];
    let truncated = false;
    for (let pageNo = 1; pageNo <= pageCap; pageNo++) {
      const body = { ...LIST_TEMPLATE, status, packState, orderBy, pageNo, shopId: shopId ? Number(shopId) : null };
      const data = await call('/order/v2/new/pageList.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=UTF-8' },
        body: JSON.stringify(body),
      });
      const page = data?.page;
      // No page object = session expired / not logged in. A genuinely empty
      // tab still returns a page, with null or [] rows.
      if (!page || typeof page !== 'object') throw new Error(NOT_LOGGED_IN());
      if (page.rows != null && !Array.isArray(page.rows)) throw new Error('BigSeller returned an unexpected order list shape');
      const pageRows = page.rows ?? [];
      let allOld = pageRows.length > 0;
      for (const r of pageRows) {
        // Shipped tab is sorted by ship time; a row with no time is kept and
        // never ends the paging.
        const at = cutoff ? Number(r.shippedTime ?? r.finalActionTime) || null : null;
        if (at !== null && at < cutoff) continue;
        allOld = false;
        rows.push(r);
      }
      if (pageNo >= (page.totalPage || 1)) break;
      if (cutoff && allOld) break;
      if (pageNo === pageCap) truncated = true;
      else await sleep(250);
    }
    return { rows, truncated };
  }

  // Starts BigSeller's label job and waits for the PDF's temporary URL.
  // Does NOT call confirmLabelPrint, so the order is not marked printed.
  async function makeLabel(bigsellerId) {
    const mark = `${Date.now()}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;
    await call('/print/print/label/many.json', form({ orderIds: String(bigsellerId), mark, printSource: '1' }));
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      // "lable" is BigSeller's own spelling.
      const d = await call(`/print/print/getOrderPrintProgress.json?mark=${mark}&type=lable`, { method: 'GET' });
      if (d?.status === 'upload_completed' && d.fileUrl) return { fileUrl: d.fileUrl, printBatchNo: d.printBatchNo ?? null };
      if (d?.error || (d?.code && d.code !== 200)) throw new Error(`BigSeller label job failed: ${d.error || d.code}`);
    }
    throw new Error('BigSeller label job timed out');
  }

  // Marks one order printed in BigSeller. Only ever sent after MyStore Hub
  // reports the label really was printed from there.
  async function confirmPrinted(bigsellerId, printBatchNo) {
    await call('/order/confirmLabelPrint.json', form({ orderIds: String(bigsellerId), printBatchNo, markType: 'auto' }));
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const run = {
      'bs-ping': async () => true,
      'bs-list': () => listOrders(msg),
      'bs-label': () => makeLabel(msg.bigsellerId),
      'bs-confirm': () => confirmPrinted(msg.bigsellerId, msg.printBatchNo),
    }[msg?.type];
    if (!run) return false;
    run().then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: String(err?.message || err) })
    );
    return true; // async response
  });
})();
