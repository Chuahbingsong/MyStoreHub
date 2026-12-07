import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { isJntCourier, trimJntPdf, trimJntForOrders } from './jntLabel.js';

async function makePdf(pages) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) doc.addPage([200, 300 + i]); // distinct heights mark pages
  return Buffer.from(await doc.save());
}
const pageCount = async (buf) => (await PDFDocument.load(buf)).getPageCount();
const firstHeight = async (buf) => (await PDFDocument.load(buf)).getPage(0).getHeight();

test('detects J&T / JNT case-insensitively', () => {
  for (const c of ['J&T Express', 'jnt', 'JNT Express MY', 'J&amp;T', 'j & t']) assert.equal(isJntCourier(c), true, c);
  for (const c of ['SPX Express', 'LEX MY', '', null, undefined]) assert.equal(isJntCourier(c), false, String(c));
});

test('J&T 2-page label -> page 1 only', async () => {
  const out = await trimJntPdf(await makePdf(2), 'J&T Express');
  assert.equal(await pageCount(out), 1);
  assert.equal(await firstHeight(out), 300);
});

test('J&T 1-page label is unchanged (same buffer)', async () => {
  const input = await makePdf(1);
  assert.equal(await trimJntPdf(input, 'J&T Express'), input);
});

test('non-J&T 2-page label is unchanged', async () => {
  const input = await makePdf(2);
  const out = await trimJntPdf(input, 'SPX Express');
  assert.equal(out, input);
  assert.equal(await pageCount(out), 2);
});

test('corrupt J&T PDF falls back to the original', async () => {
  const input = Buffer.from('%PDF-1.4 not really a pdf');
  assert.equal(await trimJntPdf(input, 'JNT'), input);
});

test('combined J&T doc: 2 pages per order keeps every first page; other shapes untouched', async () => {
  const out = await trimJntForOrders(await makePdf(6), ['J&T', 'J&T', 'J&T']);
  assert.equal(await pageCount(out), 3);
  const odd = await makePdf(5);
  assert.equal(await trimJntForOrders(odd, ['J&T', 'J&T']), odd);
  const mixed = await makePdf(4);
  assert.equal(await trimJntForOrders(mixed, ['J&T', 'SPX']), mixed);
});

