// Where a touch lands on the agent's page, zoomed or not (src/state/agentBrowserModel.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { fitPage, heldZoom, MOST_ZOOM, NO_ZOOM, touchOnPage, zoomAt } from "../src/state/agentBrowserModel.ts";

const slot = { width: 400, height: 600 };
const wide = fitPage(slot, { width: 1280, height: 800 });
const phone = fitPage({ width: 400, height: 400 }, { width: 390, height: 844 });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

test("the page is whole, at the top and centred across", () => {
  assert.deepEqual(wide, { x: 0, y: 0, width: 400, height: 250 });
  assert.equal(phone.y, 0);
  near(phone.x * 2 + phone.width, 400);
});

test("a touch lands where the finger is, and nowhere beside the page", () => {
  assert.deepEqual(touchOnPage(200, 125, NO_ZOOM, wide), { x: 0.5, y: 0.5 });
  assert.equal(touchOnPage(200, 300, NO_ZOOM, wide), null);
  assert.equal(touchOnPage(10, 10, NO_ZOOM, phone), null);
});

test("zooming keeps the place under the fingers", () => {
  const zoom = zoomAt(NO_ZOOM, 2, 300, 100, wide, { width: 400, height: 300 });
  assert.equal(zoom.scale, 2);
  const place = touchOnPage(300, 100, zoom, wide);
  near(place.x, 0.75);
  near(place.y, 0.4);
});

test("the page can't be lost off an edge or zoomed without end", () => {
  assert.deepEqual(heldZoom({ scale: 2, x: 500, y: 500 }, wide, slot), { scale: 2, x: 0, y: 100 });
  assert.deepEqual(heldZoom({ scale: 2, x: -5000, y: -5000 }, wide, slot), { scale: 2, x: -400, y: 0 });
  assert.equal(zoomAt(NO_ZOOM, 100, 0, 0, wide, slot).scale, MOST_ZOOM);
  assert.deepEqual(zoomAt({ scale: 2, x: -400, y: 0 }, 0.1, 0, 0, wide, slot), NO_ZOOM);
});
