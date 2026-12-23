// The project's icon: three bees in formation, drawn for the menu bar or tray. docs/images/icon.svg is the same drawing.
const BODY = new Path2D('M0 -6.2C2.5 -6.2 3.5 -4.2 3.5 -1.2C3.5 2.8 1.7 5.4 0 6.8C-1.7 5.4 -3.5 2.8 -3.5 -1.2C-3.5 -4.2 -2.5 -6.2 0 -6.2Z');
const WINGS = new Path2D('M-.7 -3C-2.8 -6.4 -7.1 -7.2 -7.7 -4.8C-8.2 -2.5 -4.8 -.9 -2 -1.5ZM.7 -3C2.8 -6.4 7.1 -7.2 7.7 -4.8C8.2 -2.5 4.8 -.9 2 -1.5Z');
const BEES = [[3.6, 12.6, 0.52], [14.4, 12.6, 0.52], [9, 6.6, 0.72]]; // x, y and size on an 18 point square, the leader last

function canvas(size) {
  return Object.assign(document.createElement('canvas'), { width: size, height: size }).getContext('2d', { willReadFrequently: true });
}

const pixels = (context, size) => ({ rgba: [...context.getImageData(0, 0, size, size).data], size });

function drawBees(context, body, wings, stripes) {
  for (const [x, y, size] of BEES) {
    context.save();
    context.translate(x, y);
    context.scale(size, size);
    if (!stripes) { // one colour: keep the bees apart, and cut the stripes out
      context.globalCompositeOperation = 'destination-out';
      context.lineWidth = 1.9 / size;
      context.lineJoin = 'round';
      for (const path of [BODY, WINGS]) context.stroke(path);
      context.globalCompositeOperation = 'source-over';
    }
    context.fillStyle = wings;
    context.fill(WINGS);
    context.fillStyle = body;
    context.fill(BODY);
    context.clip(BODY);
    if (stripes) context.fillStyle = stripes;
    else context.globalCompositeOperation = 'destination-out';
    for (const [top, height] of size > 0.6 ? [[0, 1.5], [3, 1.4]] : [[0.2, 1.9]]) context.fillRect(-6, top, 12, height);
    context.restore();
  }
}

/** For the Mac menu bar, which recolours it. While an agent waits, the bees are cut out of a solid tile. */
export function menuBarIcon(waiting) {
  const size = 44; // shown 22 points high, at two pixels a point
  const context = canvas(size);
  context.setTransform(2.24, 0, 0, 2.24, 1.8, 2.3);
  drawBees(context, '#000', '#000');
  if (waiting) {
    const tile = canvas(size);
    tile.setTransform(2, 0, 0, 2, 0, 0);
    tile.roundRect(1, 1, 20, 20, 5);
    tile.fill();
    tile.globalCompositeOperation = 'destination-out';
    tile.drawImage(context.canvas, 2.6, 2.6, 16.8, 16.8);
    return pixels(tile, size);
  }
  return pixels(context, size);
}

/** For the Windows tray, which has no room for a number beside it: the project's icon, with the number on it. */
export function trayIcon(count, waiting) {
  const size = 32;
  const context = canvas(size);
  const honey = context.createLinearGradient(0, 0, 0, size);
  honey.addColorStop(0, '#ffd24a');
  honey.addColorStop(1, '#f7a600');
  context.fillStyle = honey;
  context.roundRect(0, 0, size, size, 7);
  context.fill();
  context.save();
  context.setTransform(1.62, 0, 0, 1.62, 1.4, 1.2);
  drawBees(context, '#1b1510', '#fff', '#ffc22e');
  context.restore();
  if (count) {
    context.fillStyle = waiting ? '#d9480f' : '#404040';
    context.beginPath();
    context.arc(21, 21, 11, 0, 2 * Math.PI);
    context.fill();
    context.fillStyle = '#fff';
    context.font = `700 ${count > 9 ? 14 : 18}px "Segoe UI", system-ui, sans-serif`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(count > 99 ? '99' : count, 21, 22);
  }
  return pixels(context, size);
}
