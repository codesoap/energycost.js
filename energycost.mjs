// Copyright (C) 2027  Richard Ulmer
// Licensed under the GNU Affero General Public License v3.0 or later.
// See the LICENSE file for the full text.

/**
 * createPlot creates two canvas elements below the given div and fills
 * them with an interactive plot, showing 24 hours of energy consumption
 * and production data. Plotting begins at 00:00 o'clock of the day
 * of earliest given sample in local time.
 *
 * Detailed information about samples of the graph can be shown by
 * hovering over it (or tapping on mobile). By pressing the primary
 * mouse key and dragging, information for a time span can be viewed.
 *
 * @param {HTMLElement} div - The container element for the graph.
 *     The given div must be a positioned ancestor (not use CSS
 *     "position: static"). Use CSS "touch-action: pan-y" for full mobile
 *     support.
 * @param {string} dataTsv - The energy data in this form:
 *     - Each empty line or a line beginning with '#' is ignored.
 *     - Every other line must contain a unix timestamp, then a tab
 *       character, then a consumed energy count in kWh.
 *     - Optionally, another tab character and a produced energy count in
 *       kWh may follow.
 *     - Example:
 *
 *         # unix_time	cons_kWh	prod_kWh
 *         1962831600	1843.217	212.584
 *         1962832500	1843.234	212.584
 *         1962833400	1843.254	212.584
 * @param {object} tariff - Optional cost/reward information.
 *     If given, cost and feed in compensation can be viewed in the
 *     graph. Constant prices can be given in this form:
 *
 *         {
 *             monthly: 16.9,
 *             consumption: 0.319,
 *             production: 0.077,
 *             currency: "EUR",
 *         }
 *
 *     consumption and production can be given as functions instead, if the
 *     cost/reward varies:
 *
 *         {
 *             consumption: (date) => {
 *                 const am = date.getHours() < 12;
 *                 return {
 *                     amount: am ? 0.25 : 0.35,
 *                     before: new Date(new Date(date).setHours(am ? 12 : 24, 0, 0, 0)),
 *                 };
 *             },
 *         }
 * @param {object} opts - Optional configuration.
 *     The given object may contain the fields 'colors' and 'maxGapMs'.
 *     'colors' may contain color overwrites. 'maxGapMs' is the maximum
 *     gap in milliseconds between samples, which is still considered
 *     contiguous data; defaults to 15 minutes. Complete example:
 *
 *     {
 *         colors: {
 *             bg: "black",
 *             axis: "white",
 *             axisRuler: "grey",
 *             consumptionCheap: "#fee08b",
 *             consumptionExpensive: "#7f0c25",
 *             feedIn: "#00664a",
 *             highlight: "blue",
 *         },
 *         maxGapMs: 30 * 60 * 1000,
 *     }
 * @returns {object} An object containing a destroy() method to remove
 *     the graph from div.
 */
export function createPlot(div, dataTsv, tariff = null, opts = {}) {
	const canvas = document.createElement("canvas");
	const overlay = document.createElement("canvas");
	canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
	overlay.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
	div.appendChild(canvas);
	div.appendChild(overlay);
	const ac = new AbortController();

	const mouse = {
		x: 0,
		y: 0,
		over: false,
		dragging: false,
		dragX1: 0,
		dragX2: 0,
	};
	const ctx = canvas.getContext("2d");
	const overlayCtx = overlay.getContext("2d");
	const colors = {
		bg: "black",
		axis: "white",
		axisRuler: "grey",
		consumptionCheap: "#fee08b",
		consumptionExpensive: "#7f0c25",
		feedIn: "#00664a",
		highlight: "blue",
		...opts.colors,
	};
	const pad = {
		xLabelGap: 50,
		yLabelGap: 80,
		defaultGap: 18,
	};
	const cache = {
		minCoords: { x: 0, y: 0 },
		timeAxisWidth: 0,
		powerAxisHeight: 0,
		powerAxisMin: 0,
		powerAxisMax: 0,
		powerPerTick: 0,

		midnight: 0,
		zeroY: 0,

		costPerHour: null, // Derived from tariff.monthly.
		minConsumptionCost: null,
		maxConsumptionCost: null,
	};
	const maxGapMs = opts.maxGapMs ?? 15 * 60 * 1000;
	let data = loadData(dataTsv);
	let dataSplit = splitDataWithGaps();

	div.addEventListener("pointermove", (e) => {
		updateMousePos(e);
		if (mouse.dragging && !mouseOutsideX()) mouse.dragX2 = mouse.x;
		drawOverlay();
	}, { signal: ac.signal });

	div.addEventListener("pointerdown", (e) => {
		updateMousePos(e);
		if (mouseOutsideX()) return;
		div.setPointerCapture(e.pointerId);
		const r = overlay.getBoundingClientRect();
		mouse.dragging = true;
		mouse.dragX1 = mouse.dragX2 = e.clientX - r.left;
		drawOverlay();
	}, { signal: ac.signal });

	div.addEventListener("lostpointercapture", (e) => {
		mouse.dragging = false;
		drawOverlay();
	}, { signal: ac.signal });

	div.addEventListener("pointerleave", () => {
		mouse.over = false;
		drawOverlay();
	}, { signal: ac.signal });

	function updateMousePos(e) {
		mouse.over = true;
		const r = overlay.getBoundingClientRect();
		mouse.x = e.clientX - r.left;
		mouse.y = e.clientY - r.top;
	}

	function loadData(tsv) {
		const lines = tsv
			.split(/\r?\n/)
			.filter((line) => line !== "" && !line.startsWith("#"))
			.map((line) => line.split("\t"))
			.sort((a, b) => a[0] - b[0]);
		const rows = lines.slice(1).map((curr, i) => {
			const prev = lines[i];
			if (prev.length < 2) throw new Error(`Too few columns in ${prev}`);
			if (curr.length < 2) throw new Error(`Too few columns in ${curr}`);
			const t1 = new Date(prev[0] * 1000);
			const t2 = new Date(curr[0] * 1000);

			const c1 = Number(prev[1]);
			const c2 = Number(curr[1]);
			if (Number.isNaN(c1)) throw new Error(`Invalid energy ${prev[1]}`);
			if (Number.isNaN(c2)) throw new Error(`Invalid energy ${curr[1]}`);
			if (c2 < c1) throw new Error(`Decreasing energy at record ${i + 1}`);
			const consumption = (c2 - c1) / ((t2 - t1) / 3_600_000); // Convert to kW.

			let production = 0;
			if (prev.length > 2 && curr.length > 2) {
				const p1 = Number(prev[2]);
				const p2 = Number(curr[2]);
				if (Number.isNaN(p1)) throw new Error(`Invalid energy ${prev[2]}`);
				if (Number.isNaN(p2)) throw new Error(`Invalid energy ${curr[2]}`);
				if (p2 < p1) throw new Error(`Decreasing energy at record ${i + 1}`);
				production = (p2 - p1) / ((t2 - t1) / 3_600_000); // Convert to kW.
			}

			return { time: t1, consumption: consumption, production: production };
		});
		const dayStart = rows?.length
			? new Date(rows[0].time).setHours(0, 0, 0, 0)
			: null;
		return rows.filter((row) =>
			// End might be 23 o'clock or 1 o'clock the next day around
			// summer/winter time switch, but plot always shows 24h.
			row.time <= dayStart + 24 * 60 * 60 * 1000
		);
	}

	function splitDataWithGaps() {
		// TODO: Does JS have iterators? Could save memory...
		const split = [];
		let prevTime = 0;
		data.forEach((datum) => {
			if (split.length === 0 || datum.time - prevTime > maxGapMs) {
				split.push([]);
			}
			split.at(-1).push(datum);
			prevTime = datum.time;
		});
		return split;
	}

	function resize([entry]) {
		const dpr = window.devicePixelRatio || 1;
		const exact = entry.devicePixelContentBoxSize?.[0];
		const r = canvas.getBoundingClientRect();
		canvas.width = overlay.width = exact
			? exact.inlineSize
			: Math.round(r.width * dpr);
		canvas.height = overlay.height = exact
			? exact.blockSize
			: Math.round(r.height * dpr);
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0); // draw in CSS pixels
		overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0); // draw in CSS pixels
		mouse.dragging = false;
		mouse.dragX1 = 0;
		mouse.dragX2 = 0;
		draw();
		drawOverlay();
	}

	function draw() {
		if (data.length < 1) throw new Error("No data to draw");

		const w = canvas.clientWidth, h = canvas.clientHeight;
		ctx.clearRect(0, 0, w, h);
		ctx.fillStyle = colors.bg;
		ctx.fillRect(0, 0, w, h);
		if (tooSmall()) {
			ctx.font = "14px sans-serif";
			ctx.textAlign = "center";
			ctx.textBaseline = "middle";
			ctx.fillStyle = colors.axis;
			ctx.fillText("Canvas too small", w / 2, h / 2);
			return;
		}

		updateCache(w, h);
		drawEnergy();
		drawAxes();
		drawPower();
	}

	function drawOverlay() {
		overlayCtx.clearRect(0, 0, overlay.clientWidth, overlay.clientHeight);
		if (tooSmall()) return;
		if (data.length < 1) return;

		if (Math.abs(mouse.dragX1 - mouse.dragX2) > 10) {
			// Draw drag receipt:
			drawSelection();
			return;
		}
		if (mouseOutsideX() || !mouse.over) return;

		let closestX = { index: -1, x: 0 };
		data.forEach((datum, i) => {
			const hours = (datum.time - cache.midnight) / 3_600_000;
			const x = cache.minCoords.x + cache.timeAxisWidth * hours / 24;
			if (
				closestX.index == -1 ||
				Math.abs(mouse.x - closestX.x) > Math.abs(mouse.x - x)
			) {
				closestX = { index: i, x: x };
			}
		});
		if (Math.abs(mouse.x - closestX.x) > 50) return;
		const d = data[closestX.index];
		const power = d.consumption >= d.production ? d.consumption : -d.production;
		const y = powerToY(power);

		// Draw dot:
		overlayCtx.fillStyle = colors.axis;
		overlayCtx.strokeStyle = colors.highlight;
		overlayCtx.lineWidth = 5;
		overlayCtx.beginPath();
		overlayCtx.arc(closestX.x, y, 5.5, 0, Math.PI * 2);
		overlayCtx.fill();
		overlayCtx.stroke();

		// Draw info card:
		drawInfoCard(closestX.x, y, closestX.index);
	}

	function tooSmall() {
		return canvas.clientWidth - pad.yLabelGap < 200 ||
			canvas.clientHeight - pad.xLabelGap < 120;
	}

	function drawSelection() {
		drawHighlight();

		const x1 = Math.min(mouse.dragX1, mouse.dragX2) - cache.minCoords.x;
		const x2 = Math.max(mouse.dragX1, mouse.dragX2) - cache.minCoords.x;
		const time1 = xToTime(x1);
		const time2 = xToTime(x2);
		const mins = Math.round((time2 - time1) / 60_000);
		const energy = energyInInterval(time1, time2);
		const timeCost = cache.costPerHour && mins * cache.costPerHour / 60;
		const energyCost = energyCostInInterval(time1, time2);
		const total = totalCostInSelection(timeCost, energy, energyCost);
		const someCostAvailable = timeCost || energyCost?.consumption ||
			energyCost?.production;

		const coords = receiptCoords(energy, someCostAvailable, total);
		drawReceipt(coords.x, coords.y, coords.w, coords.h);
		overlayCtx.font = "14px sans-serif";
		overlayCtx.textAlign = "center";
		overlayCtx.textBaseline = "top";
		overlayCtx.fillStyle = colors.bg;

		// Heading with timespan:
		let y = coords.y + 12;
		const toHHmm = (time) => time.toTimeString().slice(0, 5);
		const timespanText = `${toHHmm(time1)} – ${toHHmm(time2)}`;
		overlayCtx.fillText(timespanText, coords.x + coords.w / 2, y);

		// Duration line:
		y += 24;
		var xCol2 = coords.x + (someCostAvailable ? 140 : 152);
		overlayCtx.textAlign = "left";
		overlayCtx.fillText("Time", coords.x + 8, coords.y + 36);
		overlayCtx.textAlign = "right";
		overlayCtx.fillText(
			Math.floor(mins / 60) + ":" + String(mins % 60).padStart(2, "0") + " h",
			xCol2,
			coords.y + 36,
		);
		if (timeCost !== null) {
			overlayCtx.fillText(formatPrice(timeCost), coords.x + coords.w - 8, y);
		}

		// Energy cost line(s):
		if (energy === null) {
			y += 18;
			overlayCtx.globalAlpha = 0.5;
			overlayCtx.textAlign = "center";
			overlayCtx.fillText("Missing data in range", coords.x + coords.w / 2, y);
			overlayCtx.globalAlpha = 1;
		} else {
			// Consumption cost line:
			if (energy.consumption > 0) {
				y += 18;
				overlayCtx.textAlign = "left";
				overlayCtx.fillText(`Usage`, coords.x + 8, y);
				overlayCtx.textAlign = "right";
				overlayCtx.fillText(`${energy.consumption.toFixed(2)} kWh`, xCol2, y);
				if (energyCost.consumption) {
					overlayCtx.fillText(
						formatPrice(energyCost.consumption),
						coords.x + coords.w - 8,
						y,
					);
				}
			}

			// Feed in reward line:
			if (energy.production > 0) {
				y += 18;
				overlayCtx.textAlign = "left";
				overlayCtx.fillText(`Prod.`, coords.x + 8, y);
				overlayCtx.textAlign = "right";
				overlayCtx.fillText(`${energy.production.toFixed(2)} kWh`, xCol2, y);
				if (energyCost.production) {
					overlayCtx.fillText(
						formatPrice(energyCost.production),
						coords.x + coords.w - 8,
						y,
					);
				}
			}
		}

		// Total cost line:
		if (total) {
			y += 25;
			overlayCtx.fillText(formatPrice(total), coords.x + coords.w - 8, y);
			overlayCtx.beginPath();
			overlayCtx.lineWidth = 1;
			overlayCtx.setLineDash([1, 4]);
			overlayCtx.strokeStyle = colors.bg;
			overlayCtx.moveTo(coords.x + 8, y - 7);
			overlayCtx.lineTo(coords.x + coords.w - 8, y - 7);
			overlayCtx.stroke();
			overlayCtx.setLineDash([]);
		}
	}

	function drawHighlight() {
		overlayCtx.beginPath();
		overlayCtx.fillStyle = colors.highlight;
		overlayCtx.globalAlpha = 0.3;
		overlayCtx.fillRect(
			Math.min(mouse.dragX1, mouse.dragX2),
			cache.minCoords.y - cache.powerAxisHeight,
			Math.abs(mouse.dragX1 - mouse.dragX2),
			cache.powerAxisHeight - 1, // -1 to not overlap 2px thick axis.
		);
		overlayCtx.globalAlpha = 1;
	}

	function totalCostInSelection(timeCost, energy, energyCost) {
		if (
			(cache.costPerHour || energy?.consumption || energy?.production) &&
			(timeCost !== null && energyCost !== null) &&
			(!energy?.consumption ||
				(energyCost?.consumption && energyCost?.consumption > 0)) &&
			(!energy?.production ||
				(energyCost?.production && energyCost?.production < 0))
		) {
			return timeCost + (energyCost?.consumption || 0) +
				(energyCost?.production || 0);
		}
		return null;
	}

	function receiptCoords(energy, someCostAvailable, total) {
		const minDragX = Math.min(mouse.dragX1, mouse.dragX2);
		const maxDragX = Math.max(mouse.dragX1, mouse.dragX2);
		let w = 160;
		let h = 62;
		h += energy?.consumption > 0 && energy?.production > 0 ? 36 : 18;
		if (someCostAvailable) w += 66;
		if (total) h += 25;
		let y = cache.minCoords.y - cache.powerAxisHeight / 2 - h / 2;
		let x = 0;
		if (minDragX - cache.minCoords.x > w + 20) {
			x = minDragX - w - 20;
		} else if (cache.minCoords.x + cache.timeAxisWidth - maxDragX > w + 20) {
			x = maxDragX + 20;
		} else {
			x = minDragX + Math.abs(mouse.dragX1 - mouse.dragX2) / 2 - w / 2;
		}
		return { x, y, w, h };
	}

	function xToTime(x) {
		return new Date(cache.midnight + 3_600_000 * 24 * x / cache.timeAxisWidth);
	}

	function drawInfoCard(x, y, i) {
		const cost = costAt(data[i].time)?.amount;
		const reward = rewardAt(data[i].time)?.amount;
		const costText = pricePerKWh(cost);
		const rewardText = pricePerKWh(reward);
		const p = data[i].consumption - data[i].production;
		const pText = Math.abs(p) < 0.1
			? `${(p * 1000).toFixed(0)} W`
			: `${p.toFixed(2)} kW`;
		const width1 = Math.max(
			overlayCtx.measureText("12:43").width,
			overlayCtx.measureText(pText).width,
		);
		let width2 = null;
		if (cost || reward) {
			overlayCtx.font = data[i].consumption > 0
				? "bold 14px sans-serif"
				: "14px sans-serif";
			const costWidth = overlayCtx.measureText(costText).width;
			overlayCtx.font = data[i].production > 0
				? "bold 14px sans-serif"
				: "14px sans-serif";
			const rewardWidth = overlayCtx.measureText(rewardText).width;
			width2 = Math.max(costWidth, rewardWidth);
		}
		const dir = x < overlay.clientWidth / 2 ? 1 : -1;
		overlayCtx.font = "14px sans-serif";
		overlayCtx.textAlign = "right";
		overlayCtx.textBaseline = "top";
		const infoW = dir * (35 + width1 + (width2 > 0 ? width2 + 8 : 0));
		const infoH = 46;
		let infoY = Math.min(
			cache.minCoords.y - infoH - 5,
			Math.max(5, y - infoH / 2),
		);
		let infoX = x < overlay.clientWidth / 2 ? x + 30 : x - 30;

		overlayCtx.beginPath();
		drawPriceTag(infoX, infoY, infoW, infoH);
		overlayCtx.fillStyle = colors.bg;
		overlayCtx.fillText(
			data[i].time.toTimeString().slice(0, 5),
			infoX + (dir < 0 ? -25 : 25 + width1),
			infoY + 8,
		);
		overlayCtx.fillText(
			pText,
			infoX + (dir < 0 ? -25 : 25 + width1),
			infoY + 25,
		);
		if (cost) {
			overlayCtx.save();
			if (data[i].consumption > 0) {
				overlayCtx.fillStyle = colors.consumptionExpensive;
				overlayCtx.font = "bold 14px sans-serif";
			} else overlayCtx.globalAlpha = 0.3;
			overlayCtx.fillText(
				costText,
				infoX + (dir < 0 ? infoW + width2 + 8 : infoW - 5),
				infoY + 8,
			);
			overlayCtx.restore();
		}
		if (reward) {
			overlayCtx.save();
			if (data[i].production > 0) {
				overlayCtx.fillStyle = colors.feedIn;
				overlayCtx.font = "bold 14px sans-serif";
			} else overlayCtx.globalAlpha = 0.3;
			overlayCtx.fillText(
				rewardText,
				infoX + (dir < 0 ? infoW + width2 + 8 : infoW - 5),
				infoY + 25,
			);
			overlayCtx.restore();
		}
	}

	function drawPriceTag(x, y, w, h) { // negative w means "draw to left".
		const circle = (cx, cy, r) =>
			`M ${cx - r} ${cy}
			a ${r} ${r} 0 1 0 ${2 * r} 0
			a ${r} ${r} 0 1 0 ${-2 * r} 0
			z`;
		const svg = `M ${x} ${y + h - 15}
			${x} ${y + 15}
			${x + (w > 0 ? 20 : -20)} ${y}
			${x + w} ${y}
			${x + w} ${y + h}
			${x + (w > 0 ? 20 : -20)} ${y + h}
			z`;
		overlayCtx.fillStyle = colors.axis;
		overlayCtx.fill(new Path2D(svg));
		overlayCtx.fillStyle = colors.bg;
		overlayCtx.fill(new Path2D(circle(x + (w > 0 ? 10 : -10), y + h / 2, 4)));
	}

	function costAt(time) {
		if (!(time instanceof Date)) throw new Error(`expected Date, got ${time}`);
		if (!tariff || tariff.consumption === undefined) return null;
		if (Number.isFinite(tariff.consumption)) {
			return { amount: tariff.consumption, before: Infinity };
		}
		return tariff.consumption(time);
	}

	function rewardAt(time) {
		if (!(time instanceof Date)) throw new Error(`expected Date, got ${time}`);
		if (!tariff || tariff.production === undefined) return null;
		if (Number.isFinite(tariff.production)) {
			return { amount: tariff.production, before: Infinity };
		}
		return tariff.production(time);
	}

	function drawReceipt(x, y, w, h) {
		let r = 3;
		let gap = 5;
		overlayCtx.fillStyle = colors.axis;
		const n = Math.floor((w - gap) / (2 * r + gap));
		const g = (w - n * 2 * r) / (n + 1);
		const cx = (i) => x + g + r + i * (2 * r + g);
		overlayCtx.beginPath();
		overlayCtx.moveTo(x, y);
		for (let i = 0; i < n; i++) {
			overlayCtx.arc(cx(i), y, r, Math.PI, 0, true);
		}
		overlayCtx.lineTo(x + w, y);
		overlayCtx.lineTo(x + w, y + h);
		for (let i = n - 1; i >= 0; i--) {
			overlayCtx.arc(cx(i), y + h, r, 0, Math.PI, true);
		}
		overlayCtx.lineTo(x, y + h);
		overlayCtx.closePath();
		overlayCtx.fill();
	}

	function energyInInterval(time1, time2) {
		const ds = findDataSegmentContaining(time1, time2);
		if (!ds) return null;
		const from = ds.findLastIndex((d) => d.time <= time1);
		const to = ds.findIndex((d) => d.time >= time2);
		const p = ds.slice(from + 1, to + 1).reduce((sum, cur, i) => {
			const prev = ds[from + i];
			const dt = Math.min(cur.time, time2) - Math.max(prev.time, time1);
			return sum + prev.production * dt / 3_600_000;
		}, 0);
		const c = ds.slice(from + 1, to + 1).reduce((sum, cur, i) => {
			const prev = ds[from + i];
			const dt = Math.min(cur.time, time2) - Math.max(prev.time, time1);
			return sum + prev.consumption * dt / 3_600_000;
		}, 0);
		return { consumption: c, production: p };
	}

	function energyCostInInterval(time1, time2) {
		const ds = findDataSegmentContaining(time1, time2);
		if (!ds) return null;
		const from = ds.findLastIndex((d) => d.time <= time1);
		const to = ds.findIndex((d) => d.time >= time2);

		// Consumption cost:
		let consumption = 0;
		cLoop: for (let i = from + 1; i <= to; i++) {
			const prev = ds[i - 1];
			const end = Math.min(ds[i].time, time2);
			for (let t = Math.max(prev.time, time1); t < end;) {
				const price = costAt(new Date(t));
				if (!price) {
					consumption = null;
					break cLoop;
				}
				const next = Math.min(end, price.before);
				const e = prev.consumption * (next - t) / 3_600_000;
				consumption += e * price.amount;
				t = next;
			}
		}

		// Feed in reward:
		let production = 0;
		pLoop: for (let i = from + 1; i <= to; i++) {
			const prev = ds[i - 1];
			const end = Math.min(ds[i].time, time2);
			for (let t = Math.max(prev.time, time1); t < end;) {
				const reward = rewardAt(new Date(t));
				if (!reward) {
					production = null;
					break pLoop;
				}
				const next = Math.min(end, reward.before);
				const e = prev.production * (next - t) / 3_600_000;
				production -= e * reward.amount;
				t = next;
			}
		}
		return { consumption, production };
	}

	function findDataSegmentContaining(time1, time2) {
		for (const ds of dataSplit) {
			const startInSegment = ds.some((d) => d.time <= time1);
			const endInSegment = ds.some((d) => d.time >= time2);
			if (!startInSegment || !endInSegment) continue;
			return ds;
		}
		return null;
	}

	function formatPrice(amount) {
		return new Intl.NumberFormat("en-gb", {
			style: "currency",
			currency: tariff?.currency || "EUR",
			minimumFractionDigits: 3,
			maximumFractionDigits: 3,
		}).format(amount);
	}

	function pricePerKWh(amount) {
		const price = formatPrice(amount);
		return `${price}/kWh`;
	}

	function mouseOutsideX() {
		return mouse.x < cache.minCoords.x ||
			mouse.x > cache.minCoords.x + cache.timeAxisWidth;
	}

	function updateCache(w, h) {
		cache.minCoords = {
			x: pad.yLabelGap,
			y: h - pad.xLabelGap,
		};

		cache.timeAxisWidth = w - pad.yLabelGap - pad.defaultGap;

		// Power axis cache:
		cache.powerAxisHeight = h - pad.xLabelGap - pad.defaultGap;
		let yTicks;
		if (h <= 200) yTicks = 3;
		else if (h <= 300) yTicks = 4;
		else if (h <= 500) yTicks = 6;
		else if (h <= 600) yTicks = 8;
		else yTicks = 10;
		const minPower = [{ production: 0 }, ...data].map((d) => -d.production)
			.reduce((
				acc,
				val,
			) => Math.min(acc, val));
		const maxPower = [{ consumption: 0 }, ...data].map((d) => d.consumption)
			.reduce((
				acc,
				val,
			) => Math.max(acc, val));
		const ticksToPower = (n) =>
			minPower < 0
				? nicePowerTick((maxPower - minPower) / (n - 2))
				: nicePowerTick(maxPower / (n - 1));
		while (true) {
			cache.powerPerTick = ticksToPower(yTicks);
			if (yTicks < 3 || cache.powerPerTick !== ticksToPower(yTicks - 1)) break;
			yTicks--;
		}
		let y = 0;
		for (; minPower < y; y -= cache.powerPerTick);
		cache.powerAxisMin = y;
		cache.powerAxisMax = y + cache.powerPerTick * (yTicks - 1);

		cache.midnight = new Date(data[0].time).setHours(0, 0, 0, 0);
		cache.zeroY = cache.minCoords.y + cache.powerAxisHeight *
				cache.powerAxisMin / (cache.powerAxisMax - cache.powerAxisMin);

		cache.costPerHour = tariff?.monthly !== undefined
			? tariff.monthly / hoursInMonth(cache.midnight)
			: null;
		const end = cache.midnight + 24 * 3_600_000;
		cache.minConsumptionCost = Infinity;
		cache.maxConsumptionCost = -Infinity;
		for (let t = cache.midnight; t < end;) {
			const c = costAt(new Date(t));
			if (!c) {
				cache.minConsumptionCost = null;
				cache.maxConsumptionCost = null;
				break;
			}
			cache.minConsumptionCost = Math.min(cache.minConsumptionCost, c.amount);
			cache.maxConsumptionCost = Math.max(cache.maxConsumptionCost, c.amount);
			t = c.before;
		}
	}

	function hoursInMonth(time) {
		const d = new Date(time);
		const y = d.getFullYear();
		const m = d.getMonth();
		return (new Date(y, m + 1, 1) - new Date(y, m, 1)) / 3_600_000;
	}

	function nicePowerTick(v) {
		let i = 0.01;
		while (true) {
			if (i >= v) return i;
			else if (1.5 * i >= v) return 1.5 * i;
			else if (2 * i >= v) return 2 * i;
			else if (2.5 * i >= v) return 2.5 * i;
			else if (3 * i >= v) return 3 * i;
			else if (4 * i >= v) return 4 * i;
			else if (5 * i >= v) return 5 * i;
			else if (6 * i >= v) return 6 * i;
			else if (8 * i >= v) return 8 * i;
			i *= 10;
		}
	}

	// drawEnergy draws the area under the power curve.
	function drawEnergy() {
		dataSplit.forEach((ds) => {
			for (let i = 1; i < ds.length; i++) {
				let hours1 = (ds[i - 1].time - cache.midnight) / 3_600_000;
				let hours2 = (ds[i].time - cache.midnight) / 3_600_000;
				let x1 = cache.minCoords.x + cache.timeAxisWidth * hours1 / 24;
				let x2 = cache.minCoords.x + cache.timeAxisWidth * hours2 / 24;
				if (ds[i - 1].production > 0) {
					const y = powerToY(-ds[i - 1].production);
					// For now, only one color for feedIn in supported:
					ctx.fillStyle = colors.feedIn;
					ctx.fillRect(x1, y, x2 - x1 + 1, cache.zeroY - y);
				}
				if (ds[i - 1].consumption > 0) {
					const y = powerToY(ds[i - 1].consumption);
					const low = cache.minConsumptionCost;
					const high = cache.maxConsumptionCost;
					if (low !== null && high !== null && low !== high) {
						for (let t = ds[i - 1].time; t < ds[i].time;) {
							const cost = costAt(t);
							if (cost === null) break;
							const a = colors.consumptionCheap;
							const b = colors.consumptionExpensive;
							const mix = (cost.amount - low) / (high - low);
							ctx.fillStyle = mix < 0.5 ? a : b; // Fallback for old browsers.
							ctx.fillStyle = `color-mix(in oklab, ${a}, ${b} ${mix * 100}%)`;
							t = new Date(Math.min(cost.before, ds[i].time));
							hours2 = (t - cache.midnight) / 3_600_000;
							x2 = cache.minCoords.x + cache.timeAxisWidth * hours2 / 24;
							ctx.fillRect(x1, y, x2 - x1 + 1, cache.zeroY - y);
							x1 = x2;
						}
					} else {
						ctx.fillStyle = colors.consumptionExpensive;
						ctx.fillRect(x1, y, x2 - x1 + 1, cache.zeroY - y);
					}
				}
			}
		});
	}

	function drawPower() {
		dataSplit.forEach((ds) => {
			ctx.strokeStyle = colors.axis;
			ctx.lineWidth = 2;

			ctx.beginPath();
			let prevX = 0;
			ds.forEach((datum, i) => {
				const hours = (datum.time - cache.midnight) / 3_600_000;
				let x = cache.minCoords.x + cache.timeAxisWidth * hours / 24;

				// Consumption:
				if (i === 0) ctx.moveTo(x, powerToY(datum.consumption));
				else {
					ctx.moveTo(prevX, powerToY(ds[i - 1].consumption));
					ctx.lineTo(x, powerToY(ds[i - 1].consumption));
					ctx.lineTo(x, powerToY(datum.consumption));
				}

				// Production:
				if (cache.powerAxisMin < 0) {
					if (i === 0) ctx.moveTo(x, powerToY(-datum.production));
					else {
						ctx.moveTo(prevX, powerToY(-ds[i - 1].production));
						ctx.lineTo(x, powerToY(-ds[i - 1].production));
						ctx.lineTo(x, powerToY(-datum.production));
					}
				}

				prevX = x;
			});
			ctx.stroke();

			if (ds.length !== 1 && tooMuchDataForPoints()) return;
			ctx.beginPath();
			ds.forEach((datum) => {
				const hours = (datum.time - cache.midnight) / 3_600_000;
				let x = cache.minCoords.x + cache.timeAxisWidth * hours / 24;

				// Only draw one dot, if either production or consumption is 0.
				if (datum.consumption > 0 || datum.production == 0) {
					let y = powerToY(datum.consumption);
					ctx.moveTo(x + 3, y);
					ctx.arc(x, y, 3, 0, Math.PI * 2);
				}
				if (datum.production > 0) {
					let y = powerToY(-datum.production);
					ctx.moveTo(x + 3, y);
					ctx.arc(x, y, 3, 0, Math.PI * 2);
				}
			});
			ctx.fill();
		});
	}

	function tooMuchDataForPoints() {
		if (data.length < 2) return false;
		// At least 10 px on x axis between each pair of dots:
		const minTimeGap = (10 * 24 * 3_600_000) / cache.timeAxisWidth;
		for (let i = 1; i < data.length; i++) {
			if (data[i].time - data[i - 1].time < minTimeGap) return true;
		}
		return false;
	}

	function drawAxes() {
		drawTimeAxis();
		drawPowerAxis();
	}

	function drawTimeAxis() {
		ctx.beginPath();
		ctx.strokeStyle = colors.axis;
		ctx.lineWidth = 2;
		ctx.moveTo(cache.minCoords.x, cache.minCoords.y);
		ctx.lineTo(cache.minCoords.x + cache.timeAxisWidth, cache.minCoords.y);
		ctx.stroke();
		let xTicks;
		let hoursPerTick;
		if (cache.timeAxisWidth <= 200) {
			xTicks = 2;
			hoursPerTick = 24;
		} else if (cache.timeAxisWidth <= 500) {
			xTicks = 3;
			hoursPerTick = 12;
		} else if (cache.timeAxisWidth <= 1_000) {
			xTicks = 7;
			hoursPerTick = 4;
		} else {
			xTicks = 13;
			hoursPerTick = 2;
		}
		ctx.font = "14px sans-serif";
		ctx.textAlign = "center";
		ctx.fillStyle = colors.axis;
		ctx.textBaseline = "top";
		const xTickWidth = cache.timeAxisWidth / (xTicks - 1);
		const t = new Date(cache.midnight);
		const label = `Daytime at ${t.toLocaleDateString("sv-SE")} in hours`;
		ctx.fillText(
			label,
			cache.minCoords.x + cache.timeAxisWidth / 2,
			cache.minCoords.y + 32,
		);
		for (let i = 0; i < xTicks; i++) {
			ctx.beginPath();
			ctx.lineWidth = 2;
			ctx.strokeStyle = colors.axis;
			ctx.moveTo(cache.minCoords.x + i * xTickWidth, cache.minCoords.y - 1);
			ctx.lineTo(cache.minCoords.x + i * xTickWidth, cache.minCoords.y + 10);
			ctx.stroke();

			ctx.fillText(
				t.getHours(),
				cache.minCoords.x + i * xTickWidth,
				cache.minCoords.y + 15,
			);
			t.setTime(t.getTime() + hoursPerTick * 60 * 60 * 1000);

			if (i > 0 && i < xTicks - 1) {
				ctx.beginPath();
				ctx.lineWidth = 1;
				ctx.setLineDash([4, 4]);
				ctx.strokeStyle = colors.axisRuler;
				ctx.moveTo(cache.minCoords.x + i * xTickWidth, cache.minCoords.y - 1);
				ctx.lineTo(
					cache.minCoords.x + i * xTickWidth,
					cache.minCoords.y - cache.powerAxisHeight,
				);
				ctx.stroke();
				ctx.setLineDash([]);
			}
		}
	}

	function drawPowerAxis() {
		const eps = 0.000_001;
		ctx.beginPath();
		ctx.strokeStyle = colors.axis;
		ctx.lineWidth = 2;
		ctx.moveTo(cache.minCoords.x, cache.minCoords.y);
		ctx.lineTo(cache.minCoords.x, cache.minCoords.y - cache.powerAxisHeight);
		ctx.stroke();
		ctx.font = "14px sans-serif";
		ctx.textAlign = "right";
		ctx.fillStyle = colors.axis;
		ctx.textBaseline = "middle";
		{
			ctx.save();
			ctx.translate(12, cache.minCoords.y - cache.powerAxisHeight / 2);
			ctx.rotate(-Math.PI / 2);
			ctx.textAlign = "center";
			ctx.fillText("Power usage in kW", 0, 0);
			ctx.rotate(0);
			ctx.restore();
		}
		const yTickWidth = cache.powerAxisHeight /
			((cache.powerAxisMax - cache.powerAxisMin) /
				cache.powerPerTick);
		let power = cache.powerAxisMin;
		for (
			let y = cache.minCoords.y;
			y >= cache.minCoords.y - cache.powerAxisHeight - eps;
			y -= yTickWidth
		) {
			ctx.beginPath();
			ctx.lineWidth = 2;
			ctx.strokeStyle = colors.axis;
			ctx.moveTo(cache.minCoords.x + 1, y);
			ctx.lineTo(cache.minCoords.x - 10, y);
			ctx.stroke();
			ctx.fillText(
				power.toFixed(cache.powerPerTick < 0.03 ? 3 : 2),
				cache.minCoords.x - 15,
				y,
			);
			if (power > cache.powerAxisMin + eps) {
				ctx.beginPath();
				ctx.lineWidth = power === 0 ? 2 : 1;
				ctx.setLineDash([4, 4]);
				ctx.strokeStyle = power === 0 ? colors.axis : colors.axisRuler;
				ctx.moveTo(cache.minCoords.x + 1, y);
				ctx.lineTo(cache.minCoords.x + cache.timeAxisWidth, y);
				ctx.stroke();
				ctx.setLineDash([]);
			}
			power += cache.powerPerTick;
		}
	}

	function powerToY(power) {
		return cache.zeroY - cache.powerAxisHeight *
				power / (cache.powerAxisMax - cache.powerAxisMin);
	}

	const ro = new ResizeObserver(resize);
	ro.observe(canvas);

	return {
		destroy() {
			ac.abort();
			ro.disconnect();
			canvas.remove();
			overlay.remove();
		},
	};
}
