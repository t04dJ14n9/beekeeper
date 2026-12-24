import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resized } from '../widget/ui/size.js';

const screen = { availWidth: 1920, availHeight: 1000 };

test('the width follows the pointer, within the screen', () => {
  const from = { width: 348, shown: 300 };
  assert.deepEqual(resized(from, 100, 0, screen), { width: 448, height: undefined });
  assert.equal(resized(from, -300, 0, screen).width, 280);
  assert.equal(resized(from, 5000, 0, screen).width, 1896);
});

test('the height is a limit', () => {
  const height = (from, taller) => resized({ width: 348, ...from }, 0, taller, screen).height;
  assert.equal(height({ shown: 360 }, 140), 500);
  assert.equal(height({ shown: 500, height: 500 }, -100), 400);
  assert.equal(height({ shown: 500, height: 500 }, -450), 200);
  assert.equal(height({ shown: 500, height: 500 }, 900), 800);
});

test('dragging a short card does not cut long ones', () => {
  const height = (from, taller) => resized({ width: 348, ...from }, 0, taller, screen).height;
  assert.equal(height({ shown: 120 }, 10), undefined);
  assert.equal(height({ shown: 120, height: 500 }, 10), 500);
  assert.equal(height({ shown: 120, height: 500 }, -10), 500);
  assert.equal(height({ shown: 120 }, -10), undefined);
});
