/* pid-symbols.js — ISA-style P&ID symbol library.
 *
 * Every symbol is drawn centred on (0,0) in its own local space and then
 * translated / rotated into place, so the same shape works at any orientation.
 * Labels are placed in a counter-rotated group so text always reads level, the
 * way it does on a real drawing.
 *
 * Add your own symbol by writing a draw function and registering it in SYMBOLS.
 */

const NS = 'http://www.w3.org/2000/svg';

export function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v);
  }
  for (const child of children.flat(Infinity)) {
    if (child) node.append(child);
  }
  return node;
}

/** Multi-line SVG text. `\n` in a label becomes separate <tspan> rows. */
export function svgText(text, attrs = {}) {
  const lines = String(text ?? '').split('\n');
  const node = svgEl('text', attrs);
  const x = attrs.x ?? 0;
  lines.forEach((line, i) => {
    node.append(svgEl('tspan', { x, dy: i === 0 ? 0 : (attrs['line-height'] ?? 12) }, document.createTextNode(line)));
  });
  return node;
}

// ------------------------------------------------------------ primitives --

/**
 * Shared paint, appended once to the drawing's <defs> by page-pid.js: the
 * combustion core and the exhaust plume. Both are invisible at rest and fade
 * in only while the chamber makes pressure. Stop colours come from CSS
 * (`.pid-flame-*`), so they follow the theme tokens.
 */
export function symbolDefs() {
  const stops = (spec) => spec.map(([offset, cls, a]) =>
    svgEl('stop', { offset, class: cls, 'stop-opacity': a }));
  return [
    svgEl('radialGradient', { id: 'pid-hot', cx: 0.5, cy: 0.45, r: 0.6 },
      stops([[0, 'pid-flame-a', 0.34], [0.6, 'pid-flame-b', 0.12], [1, 'pid-flame-b', 0]])),
    svgEl('linearGradient', { id: 'plume-gradient', x1: 0, y1: 0, x2: 0, y2: 1 },
      stops([[0, 'pid-flame-a', 0.9], [0.4, 'pid-flame-a', 0.6], [1, 'pid-flame-b', 0]])),
  ];
}

/** Path for an upright vessel: barrel with elliptical heads of depth `cap`. */
function uprightBody(hw, hh, cap, capBottom = cap) {
  return `M${-hw},${-hh + cap} A${hw},${cap} 0 0 1 ${hw},${-hh + cap}
          L${hw},${hh - capBottom} A${hw},${capBottom} 0 0 1 ${-hw},${hh - capBottom} Z`;
}

/** Path for a vessel on its side: barrel with elliptical heads left and right. */
function lyingBody(hw, hh, cap) {
  return `M${-hw + cap},${-hh} L${hw - cap},${-hh} A${cap},${hh} 0 0 1 ${hw - cap},${hh}
          L${-hw + cap},${hh} A${cap},${hh} 0 0 1 ${-hw + cap},${-hh} Z`;
}

/** A port boss: the short stub a line is welded onto. */
function boss(x, y, w = 10, h = 5) {
  return svgEl('rect', { x: x - w / 2, y, width: w, height: h, class: 'sym-fill' });
}

/**
 * A vessel: a plain body, whatever state is drawn inside it (the liquid),
 * then the outline on top so the liquid never covers the wall. No internals,
 * seams or shading -- the only thing inside a tank is what it holds.
 */
function shell(d, inner = []) {
  return [
    svgEl('path', { d, class: 'sym-body' }),
    ...inner,
    svgEl('path', { d, class: 'sym-outline' }),
  ];
}

/** The classic two-triangle valve body ("bowtie"). */
function bowtie(w = 40, h = 24) {
  const hw = w / 2, hh = h / 2;
  return svgEl('g', {},
    svgEl('path', { d: `M${-hw},${-hh} L${-hw},${hh} L0,0 Z`, class: 'sym-fill' }),
    svgEl('path', { d: `M${hw},${-hh} L${hw},${hh} L0,0 Z`, class: 'sym-fill' })
  );
}

function stem(toY = -16, fromY = 0) {
  return svgEl('line', { x1: 0, y1: fromY, x2: 0, y2: toY, class: 'sym-line' });
}

/** Solenoid operator: a small square coil can on the stem. */
function solenoidCan() {
  return svgEl('rect', { x: -6, y: -26, width: 12, height: 10, class: 'sym-op' });
}

/** Pneumatic operator: the ISA diaphragm dome, spring side down. */
function diaphragm() {
  return svgEl('path', { d: 'M-12,-16 A12,10 0 0 1 12,-16 Z', class: 'sym-op' });
}

/** Pneumatic (rack-and-pinion) actuator: a flat box on the stem. */
function actuatorBox() {
  return svgEl('rect', { x: -10, y: -23, width: 20, height: 7, class: 'sym-op' });
}

// -------------------------------------------------------------- symbols --

const SYMBOLS = {
  /** Solenoid valve: bowtie, stem, coil can. */
  'valve-solenoid': () => svgEl('g', {},
    bowtie(),
    stem(-16),
    solenoidCan(),
  ),

  /**
   * Pneumatically actuated ball valve: a bowtie with the ball at the seat,
   * under a box actuator.
   */
  'valve-ball': () => svgEl('g', {},
    bowtie(),
    svgEl('circle', { cx: 0, cy: 0, r: 4, class: 'sym-op' }),
    stem(-16, -4),   // from the ball's edge, so the shaft never crosses it
    actuatorBox(),
  ),

  /** Manual (hand) valve: bowtie + T-handle. */
  'valve-manual': () => svgEl('g', {},
    bowtie(),
    stem(-18),
    svgEl('line', { x1: -9, y1: -18, x2: 9, y2: -18, class: 'sym-line' })
  ),

  /** Motorized valve. */
  'valve-motor': () => svgEl('g', {},
    bowtie(),
    stem(-14),
    svgEl('circle', { cx: 0, cy: -21, r: 7, class: 'sym-op' }),
    svgEl('text', { x: 0, y: -18, class: 'sym-glyph' }, document.createTextNode('M'))
  ),

  /** Igniter: a spark gap between two electrodes, in line art. */
  'valve-igniter': () => svgEl('g', {},
    svgEl('circle', { cx: 0, cy: 0, r: 12, class: 'sym-fill' }),
    svgEl('path', { d: 'M-12,0 L-5,0 M5,0 L12,0 M-4,-4 L-1,1 L1,-1 L4,4', class: 'sym-spark' })
  ),

  /**
   * Check valve: flow-direction triangle against a seat bar (diode form).
   * Deliberately small. It marks where backflow is blocked; nobody acts on it.
   */
  'check-valve': () => svgEl('g', {},
    svgEl('path', { d: 'M-8,-7 L-8,7 L6,0 Z', class: 'sym-fill' }),
    svgEl('line', { x1: 6, y1: -8, x2: 6, y2: 8, class: 'sym-line' })
  ),

  /** Pressure relief valve: small bowtie with a spring on the stem. */
  'relief-valve': () => svgEl('g', {},
    bowtie(24, 14),
    svgEl('path', { d: 'M0,0 L0,-9 L-4,-11.5 L4,-16 L-4,-20.5 L0,-23', class: 'sym-line' }),
    svgEl('line', { x1: -6, y1: -23, x2: 6, y2: -23, class: 'sym-line' })
  ),

  /** Pressure regulator: bowtie with a diaphragm dome on the stem. */
  regulator: () => svgEl('g', {},
    bowtie(),
    stem(-16),
    diaphragm(),
  ),

  /** Filter: the ISA diamond with the element drawn as a dashed line. */
  filter: () => svgEl('g', {},
    svgEl('path', { d: 'M0,-13 L16,0 L0,13 L-16,0 Z', class: 'sym-fill' }),
    svgEl('line', { x1: 0, y1: -13, x2: 0, y2: 13, class: 'sym-element' })
  ),

  /** Cavitating venturi: converging-diverging throat in the run line. */
  venturi: () => svgEl('g', {},
    svgEl('path', { d: 'M-22,-12 L-5,-4 L5,-4 L22,-12 L22,12 L5,4 L-5,4 L-22,12 Z', class: 'sym-fill' }),
    svgEl('path', { d: 'M-22,-12 L-22,12 M22,-12 L22,12', class: 'sym-line' })
  ),

  /** Restriction orifice: a pinched throat in the line, for a flow-limiting orifice plate. */
  orifice: () => svgEl('g', {},
    svgEl('path', { d: 'M-10,-10 Q0,-3 10,-10 L10,10 Q0,3 -10,10 Z', class: 'sym-fill' })
  ),

  /** Rupture / burst disk: bowed disk between two plates. */
  'burst-disk': () => svgEl('g', {},
    svgEl('line', { x1: -10, y1: -12, x2: -10, y2: 12, class: 'sym-line' }),
    svgEl('line', { x1: 10, y1: -12, x2: 10, y2: 12, class: 'sym-line' }),
    svgEl('path', { d: 'M-10,0 Q0,-12 10,0', class: 'sym-line', fill: 'none' })
  ),

  /**
   * Vent to atmosphere: a gooseneck. The line rises and turns back down, the
   * way a vent stack is actually built so rain does not run into it -- and a
   * shape an engineer recognises, where the old open chevron read as an arrow
   * pointing at the sky.
   */
  'vent-stack': () => svgEl('g', {},
    svgEl('path', { d: 'M0,22 L0,-4 A7,7 0 0 1 14,-4 L14,4', class: 'sym-line', fill: 'none' }),
    svgEl('path', { d: 'M10,4 L18,4', class: 'sym-line' })
  ),

  /** Drain / catch basin. */
  drain: () => svgEl('g', {},
    svgEl('path', { d: 'M-14,-10 L14,-10 L4,10 L-4,10 Z', class: 'sym-fill' }),
    svgEl('line', { x1: -18, y1: -10, x2: 18, y2: -10, class: 'sym-line' })
  ),

  /** Quick disconnect / umbilical. */
  qd: () => svgEl('g', {},
    svgEl('path', { d: 'M-12,-12 L-3,-12 L-3,12 L-12,12', class: 'sym-line', fill: 'none' }),
    svgEl('path', { d: 'M12,-12 L3,-12 L3,12 L12,12', class: 'sym-line', fill: 'none' })
  ),

  /**
   * Off-drawing connector: a flag with the caption INSIDE it, on its own
   * background. The old form printed the caption straight over whatever
   * happened to be behind the arrow, which on a drawing this dense was
   * usually a pipe. `rot: 180` points the flag left.
   */
  terminator: (c) => {
    const hw = flagWidth(c.label) / 2;
    return svgEl('g', {},
      svgEl('path', { d: `M${-hw},-10 L${hw - 9},-10 L${hw},0 L${hw - 9},10 L${-hw},10 Z`, class: 'sym-flag' })
    );
  },

  /** Hatched structural mount. */
  'thrust-mount': (c) => {
    const w = c.w ?? 130, hw = w / 2;
    const g = svgEl('g', {}, svgEl('rect', { x: -hw, y: -7, width: w, height: 14, class: 'sym-fill' }));
    for (let x = -hw + 5; x < hw; x += 11) {
      g.append(svgEl('line', { x1: x, y1: 7, x2: x + 8, y2: -7, class: 'sym-hatch' }));
    }
    return g;
  },

  /**
   * Run tank. Upright, it is the stand's propellant tank: a barrel with 2:1
   * elliptical heads and a port boss top and bottom for the press and outlet
   * lines. The liquid fills it from the bottom in the fluid's colour, with its
   * free surface drawn as one line, so the level is the first thing read.
   *
   * Wider than tall, it lies on its side on two saddles -- the surge tank.
   */
  tank: (c) => {
    const w = c.w ?? 130, h = c.h ?? 220;
    const hw = w / 2, hh = h / 2;
    const clip = svgEl('clipPath', { id: `clip-${c.id}` });
    const inside = { 'clip-path': `url(#clip-${c.id})` };
    const liquid = [
      svgEl('rect', { id: `level-${c.id}`, x: -hw, y: hh, width: w, height: 0, class: 'sym-level', ...inside }),
      // The free surface. Moved with the level by page-pid.js.
      svgEl('line', { id: `surface-${c.id}`, x1: -hw, x2: hw, y1: hh, y2: hh, class: 'sym-surface', ...inside, display: 'none' }),
    ];
    const g = svgEl('g', { style: `--fluid: var(--fluid-${c.fluid || 'n2'})` }, clip);

    if (w > h) {
      const cap = Math.min(hh * 0.6, hw * 0.3);
      const d = lyingBody(hw, hh, cap);
      clip.append(svgEl('path', { d }));
      const saddle = (x) => svgEl('path', { d: `M${x - 9},${hh + 5} L${x - 6},${hh - 4} L${x + 6},${hh - 4} L${x + 9},${hh + 5} Z`, class: 'sym-fill' });
      g.append(
        // Saddles first, so the shell sits in them.
        saddle(-hw * 0.55), saddle(hw * 0.55),
        ...shell(d, liquid),
        boss(0, -hh - 4),
        boss(0, hh - 1),
        svgText('', { id: `tanklevel-${c.id}`, x: 0, y: 4, class: 'sym-tank-level', 'text-anchor': 'middle' })
      );
      return g;
    }

    // 2:1 elliptical heads, capped so a short, wide tank does not become a pill.
    const cap = Math.min(hw * 0.5, h * 0.2);
    const d = uprightBody(hw, hh, cap);
    clip.append(svgEl('path', { d }));
    g.append(
      ...shell(d, liquid),
      boss(0, -hh - 4, 12, 6),
      boss(0, hh - 2, 12, 6),
      // Differential-pressure fill level, painted over the liquid. Hidden
      // until page-pid.js has a number to put in it.
      svgText('', { id: `tanklevel-${c.id}`, x: 0, y: 6, class: 'sym-tank-level', 'text-anchor': 'middle' })
    );
    return g;
  },

  /**
   * High-pressure gas cylinders: the 6K bottles on the stand. Hemispherical
   * shoulder, a near-flat base, the valve on the neck, and -- for a bank -- a
   * pigtail from each valve into a shared manifold with one line up from the
   * centre.
   *
   * `count` draws that many bottles side by side inside `w`. A bank's pipe
   * starts at (x, y - h/2 - 24); a single bottle's at (x, y - h/2 - 14).
   */
  bottle: (c) => {
    const n = Math.max(1, Math.round(c.count ?? 1));
    const W = c.w ?? 90, h = c.h ?? 170, hh = h / 2;
    const gap = n > 1 ? 8 : 0;
    const w = (W - gap * (n - 1)) / n, hw = w / 2;
    const g = svgEl('g', {});
    const manifoldY = -hh - 20;
    const pigtails = [];
    for (let i = 0; i < n; i++) {
      const cx = -W / 2 + hw + i * (w + gap);
      g.append(svgEl('g', { transform: `translate(${cx},0)` },
        ...shell(uprightBody(hw, hh, hw * 0.95, 5)),
        // Cylinder valve on the neck.
        svgEl('rect', { x: -4, y: -hh - 9, width: 8, height: 9, class: 'sym-fill' }),
      ));
      if (n > 1) {
        // Pigtail: out of the valve's side outlet and up into the manifold.
        const side = cx < 0 ? 1 : -1;
        pigtails.push(cx + side * 9);
        g.append(svgEl('path', {
          d: `M${cx + side * 4},${-hh - 5} L${cx + side * 9},${-hh - 5} L${cx + side * 9},${manifoldY}`,
          class: 'sym-line',
        }));
      }
    }
    if (n > 1) {
      g.append(
        svgEl('line', { x1: Math.min(...pigtails), y1: manifoldY, x2: Math.max(...pigtails), y2: manifoldY, class: 'sym-line' }),
        svgEl('line', { x1: 0, y1: manifoldY, x2: 0, y2: -hh - 24, class: 'sym-line' })
      );
    } else {
      g.append(svgEl('line', { x1: 0, y1: -hh - 9, x2: 0, y2: -hh - 14, class: 'sym-line' }));
    }
    return g;
  },

  /**
   * LOX supply dewar: a squat vessel with the liquid withdrawal valve on top.
   * The line leaves the withdrawal valve at (x, y - h/2 - 17).
   */
  dewar: (c) => {
    const w = c.w ?? 84, h = c.h ?? 100;
    const hw = w / 2 - 4, hh = h / 2;
    const top = -hh + 8, bottom = hh - 8;
    const d = `M${-hw},${top + 8} A${hw},8 0 0 1 ${hw},${top + 8} L${hw},${bottom - 6}
               Q${hw},${bottom} ${hw - 6},${bottom} L${-hw + 6},${bottom} Q${-hw},${bottom} ${-hw},${bottom - 6} Z`;
    return svgEl('g', {},
      ...shell(d),
      // Withdrawal valve.
      svgEl('rect', { x: -4, y: top - 6, width: 8, height: 8, class: 'sym-fill' }),
      svgEl('line', { x1: 0, y1: top - 6, x2: 0, y2: -hh - 17, class: 'sym-line' }),
    );
  },

  /**
   * Air compressor: a horizontal receiver with the motor and the pump head on
   * top of it. Discharges from the bottom of the receiver at (x, y + 35).
   */
  compressor: (c) => {
    const w = c.w ?? 84;
    const hw = w / 2;
    const rY = 16, rH = 13;            // receiver centre, half-height
    return svgEl('g', {},
      svgEl('g', { transform: `translate(0,${rY})` },
        ...shell(lyingBody(hw, rH, rH * 0.8)),
        boss(0, rH - 1, 8, 4),
      ),
      // Motor, and the pump head beside it.
      svgEl('rect', { x: -30, y: -18, width: 28, height: 15, class: 'sym-fill' }),
      svgEl('path', { d: 'M4,-3 L8,-26 L26,-26 L30,-3 Z', class: 'sym-fill' }),
      svgEl('line', { x1: 0, y1: rY + rH + 3, x2: 0, y2: 35, class: 'sym-line' }),
    );
  },

  /**
   * Thrust chamber: injector head, the chamber barrel and the
   * converging-diverging nozzle, drawn as one continuous contour.
   */
  engine: (c) => {
    const w = c.w ?? 120, h = c.h ?? 260;
    const hw = w / 2;
    const chamberW = w * 0.75, chw = chamberW / 2;
    const injH = Math.min(40, h * 0.2);
    const barrelBottom = h * 0.55;
    const throatY = h * 0.72, throatW = w * 0.26, thw = throatW / 2;
    const exitY = h, exitW = w * 0.84, ehw = exitW / 2;
    const contour = `M${-chw},${injH} L${-chw},${barrelBottom} L${-thw},${throatY} L${-ehw},${exitY}
                     L${ehw},${exitY} L${thw},${throatY} L${chw},${barrelBottom} L${chw},${injH} Z`;

    return svgEl('g', {},
      svgEl('rect', { x: -hw, y: 0, width: w, height: injH, class: 'sym-fill' }),
      ...shell(contour, [
        // Warm core where the propellants burn -- dark until the chamber
        // makes pressure; page-pid.js fades it in with the plume.
        svgEl('path', { id: `hot-${c.id}`, d: contour, fill: 'url(#pid-hot)', class: 'sym-hot', opacity: 0 }),
      ]),
      // Exhaust plume, shown only while the chamber is producing pressure.
      // Kept short enough to clear the engine label beneath it.
      svgEl('path', {
        id: `plume-${c.id}`,
        d: `M${-ehw + 6},${exitY} L${-ehw - 8},${exitY + 40} L0,${exitY + 60} L${ehw + 8},${exitY + 40} L${ehw - 6},${exitY} Z`,
        class: 'sym-plume',
        opacity: 0,
      })
    );
  },

  /**
   * Bitmap logo for the drawing title block. Swaps with the theme.
   *
   * `w`/`h` size the CANVAS, not the mark: `meet` fits the whole PNG, so any
   * transparent margin the artwork carries is inside the box and the visible
   * mark comes out smaller than the numbers suggest. Size it by eye against
   * the title text rather than by the file's dimensions.
   */
  logo: (c) => {
    const w = c.w ?? 48, h = c.h ?? 48;
    const img = svgEl('image', {
      x: -w / 2, y: -h / 2, width: w, height: h,
      preserveAspectRatio: 'xMidYMid meet',
      class: 'pid-logo',
      id: `logo-${c.id}`,
    });
    img.setAttribute('href', c.src);
    return svgEl('g', {}, img);
  },

  text: () => svgEl('g', {}),

  /**
   * A boundary around part of the system: the hashed box a P&ID draws
   * around ground support equipment, or the outline of the vehicle itself.
   * Unlike every other symbol it is placed by its TOP-LEFT corner, because a
   * box is laid out by its edges. page-pid.js draws these underneath the
   * pipes, so a line crossing into a box is never hidden by it.
   */
  region: (c) => svgEl('rect', {
    x: 0, y: 0, width: c.w ?? 200, height: c.h ?? 120, rx: c.variant === 'vehicle' ? 18 : 3,
    class: c.variant === 'vehicle' ? 'pid-region vehicle' : 'pid-region',
  }),
};

// -------------------------------------------------------------- assembly --

/**
 * Valves nobody can move from this screen. They draw in a quieter ink than
 * the actuated valves so the eye lands on what the ground controller can
 * actually do, and reads the rest as context.
 */
const PASSIVE = new Set(['valve-manual', 'relief-valve', 'check-valve', 'regulator']);

/** Build one static P&ID component (everything except valves and sensors). */
export function renderComponent(c) {
  const g = svgEl('g', {
    class: PASSIVE.has(c.type) ? 'pid-component passive' : 'pid-component',
    transform: `translate(${c.x},${c.y})`,
    dataset: { compId: c.id, compType: c.type },
  });

  if (c.type === 'text') {
    g.append(svgText(c.label, {
      x: 0, y: 0,
      class: c.muted ? 'pid-title muted' : 'pid-title',
      'text-anchor': c.anchor || 'middle',
      'font-size': c.size ?? 13,
      'font-weight': c.weight ?? 600,
      'line-height': (c.size ?? 13) + 4,
    }));
    return g;
  }

  const draw = SYMBOLS[c.type];
  if (!draw) {
    console.warn(`[pid] unknown component type "${c.type}" for ${c.id}`);
    return g;
  }

  // A region's caption sits inside its top-left corner, the way a drawing
  // names a hashed GSE box, rather than hanging below it like a symbol's.
  if (c.type === 'region') {
    g.classList.add('pid-region-group');
    g.append(draw(c));
    if (c.label) {
      g.append(svgText(c.label, {
        x: 10, y: 17,
        class: c.variant === 'vehicle' ? 'pid-region-label vehicle' : 'pid-region-label',
        'text-anchor': 'start',
        'line-height': 12,
      }));
    }
    if (c.sub) {
      g.append(svgText(c.sub, { x: 10, y: 30, class: 'pid-sublabel', 'text-anchor': 'start', 'line-height': 10 }));
    }
    return g;
  }

  const transforms = [];
  if (c.rot) transforms.push(`rotate(${c.rot})`);
  if (c.scale && c.scale !== 1) transforms.push(`scale(${c.scale})`);
  const body = svgEl('g', { transform: transforms.length ? transforms.join(' ') : null });
  body.append(draw(c));
  g.append(body);

  // A flag carries its caption inside itself, nudged away from the point.
  if (c.type === 'terminator') {
    if (c.label) {
      g.append(svgText(c.label, {
        x: c.rot === 180 ? 4 : -4, y: 3.5,
        class: 'pid-flag-text',
        'text-anchor': 'middle',
      }));
    }
    return g;
  }

  // Labels live outside the rotated group so they always read horizontally.
  // `labelSide` puts them beside the symbol instead of under it, for a
  // symbol sitting on a vertical line where "under" means "on the pipe".
  // A compressor's discharge runs straight down out of its receiver, so
  // "under it" is on the pipe: its label goes to the side.
  const side = c.labelSide || (c.type === 'compressor' ? 'right' : 'bottom');
  const pos = labelPosition(side, c.labelOffset ?? defaultLabelOffset(c, side));
  const lines = String(c.label ?? '').split('\n').length;
  if (c.label) {
    g.append(svgText(c.label, {
      x: pos.x,
      // Side labels are centred on the symbol as a block, not hung from it.
      y: side === 'left' || side === 'right' ? pos.y - (lines - 1) * 5.5 : pos.y,
      class: 'pid-label',
      'text-anchor': pos.anchor,
      'line-height': 11,
    }));
  }
  if (c.sub) {
    g.append(svgText(c.sub, {
      x: pos.x, y: pos.y + lines * 11,
      class: 'pid-sublabel',
      'text-anchor': pos.anchor,
      'line-height': 10,
    }));
  }
  return g;
}

/** Where a label anchors for each side, at `offset` from the symbol centre. */
function labelPosition(side, offset) {
  switch (side) {
    case 'right': return { x: offset, y: 4, anchor: 'start' };
    case 'left': return { x: -offset, y: 4, anchor: 'end' };
    case 'top': return { x: 0, y: -offset, anchor: 'middle' };
    default: return { x: 0, y: offset, anchor: 'middle' };
  }
}

function defaultLabelOffset(c, side) {
  if (side === 'bottom') return labelOffsetFor(c);
  if (side === 'top') return 16;
  switch (c.type) {
    case 'check-valve': return 16;
    case 'vent-stack': return 18;
    case 'compressor': return (c.w ?? 84) / 2 + 8;
    default: return 22;
  }
}

/** Width of a terminator flag: enough for its longest line, plus the point. */
function flagWidth(label) {
  const longest = Math.max(0, ...String(label ?? '').split('\n').map((l) => l.length));
  return Math.max(30, longest * 6.1 + 22);
}

function labelOffsetFor(c) {
  switch (c.type) {
    case 'tank': return -(c.h ?? 220) / 2 + 34;
    case 'bottle': return (c.count ?? 1) > 1 ? (c.h ?? 170) / 2 + 16 : 6;
    case 'dewar': return (c.h ?? 100) / 2 + 16;
    case 'compressor': return 48;
    case 'check-valve': return 20;
    case 'relief-valve': return 22;
    case 'venturi': return 26;
    case 'regulator': return 24;
    case 'filter': return 26;
    case 'orifice': return 26;
    case 'engine': return (c.h ?? 260) + 78;   // below the exhaust plume
    case 'thrust-mount': return -16;
    case 'vent-stack': return -22;
    case 'drain': return 26;
    case 'qd': return 28;
    case 'terminator': return 4;
    default: return 38;
  }
}

/** Width of a valve's state chip — fits CLOSED / PURGE / VENT in 8.5px mono. */
const VALVE_CHIP_W = 42;

/** Interactive actuator symbol. Returns the <g>; caller wires the click. */
export function renderValve(valve, groupColor) {
  const type = `valve-${valve.type}`;
  const draw = SYMBOLS[type] || SYMBOLS['valve-solenoid'];
  const p = valve.pid || { x: 0, y: 0 };

  const g = svgEl('g', {
    class: 'pid-valve',
    id: `pv-${valve.id}`,
    transform: `translate(${p.x},${p.y})`,
    dataset: { valveId: valve.id, state: 'closed', hazard: String(valve.type === 'igniter' || valve.momentary) },
    tabindex: '0',
    role: 'button',
    style: `--group-color:${groupColor}`,
  });

  // Generous invisible hit area — these get clicked under stress, on a laptop
  // trackpad, in the sun. It stops short of the tag below the symbol, so
  // only the symbol itself actuates.
  g.append(svgEl('rect', { x: -30, y: -34, width: 60, height: 62, class: 'pid-hit' }));

  const body = svgEl('g', { transform: p.rot ? `rotate(${p.rot})` : null });
  body.append(draw(valve));
  g.append(body);

  g.append(svgEl('title', {}, document.createTextNode(
    p.tag ? `${p.tag} · ${valve.id} — ${valve.name}` : `${valve.id} — ${valve.name}`,
  )));

  // The tag stencilled on the hardware (S1, PB2...) IS the label. It is what
  // an operator at the stand reads off the panel, so a symbol on the drawing
  // matches a valve in front of them with no translation step in between.
  // Falls back to the GC-4 id rather than going blank if a valve has no tag;
  // the id stays reachable on hover either way.
  //
  // A valve on a vertical line gets its label BESIDE the symbol, on the side
  // away from the actuator: under it would be on the pipe. rot 90 puts the
  // actuator on the right, rot -90 on the left; `labelSide` overrides.
  const rot = p.rot ?? 0;
  const side = p.labelSide
    || (rot === 90 ? 'left' : (rot === -90 || rot === 270) ? 'right' : 'bottom');
  //
  // A tag may run to two lines (`\n`) where the stand names its valves by
  // function rather than by number -- "GROUND\nLOX FILL". The state line
  // drops below however many lines the tag took, and a side label is
  // centred on the symbol as a block.
  const tag = p.tag || valve.id;
  const lines = String(tag).split('\n').length;
  const lx = side === 'right' ? 34 : side === 'left' ? -34 : 0;
  const anchor = side === 'right' ? 'start' : side === 'left' ? 'end' : 'middle';
  const ly = side === 'bottom' ? 40 : -2 - (lines - 1) * 6;
  g.append(svgText(tag, { x: lx, y: ly, class: 'pid-label strong', 'text-anchor': anchor, 'line-height': 11 }));

  // The state: a small caps chip under the tag, the way a segmented control
  // shows its lit half. Bare faint text while closed; a tinted plate in the
  // open colour when it opens. Fixed width, so a chip does not grow and
  // shrink as OPEN becomes CLOSED.
  const chipW = VALVE_CHIP_W, chipH = 12;
  const cx = anchor === 'start' ? lx + chipW / 2 : anchor === 'end' ? lx - chipW / 2 : lx;
  const cy = ly + 11 * (lines - 1) + 5 + chipH / 2;
  g.append(svgEl('g', { class: 'pid-state-chip', transform: `translate(${cx},${cy})` },
    svgEl('rect', { x: -chipW / 2, y: -chipH / 2, width: chipW, height: chipH, rx: 2, class: 'pid-state-box' }),
    svgText('', { x: 0, y: 3, class: 'pid-valve-state', id: `pvs-${valve.id}`, 'text-anchor': 'middle' })
  ));

  // Coil state as MEASURED, not as commanded.
  //
  // Every other mark on this symbol shows what the stand was told to do. This
  // one shows what the current sense says actually happened, which is the only
  // thing on the drawing that can disagree with the operator. Deliberately
  // outside `body`, so it does not rotate with the symbol — an annotation
  // about the valve rather than part of it.
  const coil = svgEl('circle', {
    class: 'pid-coil',
    id: `pvc-${valve.id}`,
    cx: 20, cy: -24, r: 3,
    dataset: { coil: 'unknown' },
  });
  coil.append(svgEl('title', {}, document.createTextNode('')));
  g.append(coil);

  return g;
}

/**
 * Instrument value tile, pinned to the drawing beside the tap it reads.
 *
 *   ┌──────────┐
 *   │PT21      │   tag, condensed caps, faint
 *   │ 14.6 psi │   live value, right-aligned, with a dim unit
 *   │ ~~~~~~~~ │   the last few seconds of it, as a hairline trace
 *   └──────────┘
 *
 * Replaces the ISA bubble. A bubble is the right symbol on a paper drawing,
 * where it names an instrument; on a live screen the thing an operator needs
 * is the number and which way it is heading, and a circle is the worst shape
 * to fit either into. The tile is centred where the bubble was, so every
 * `pid.x/y` in the config still lands in the same place.
 *
 * The tile is borderless at rest; only an out-of-limits reading draws its
 * outline, so the frames on the drawing are the ones worth looking at.
 */
export const TILE = { w: 62, h: 42 };

export function renderInstrument(sensor, group) {
  const p = sensor.pid;
  if (!p) return null;
  const w = p.w ?? TILE.w, h = TILE.h;
  const x0 = p.x - w / 2, y0 = p.y - h / 2;

  const g = svgEl('g', {
    class: 'pid-instrument',
    id: `pi-${sensor.id}`,
    dataset: { status: 'stale', sensorId: sensor.id },
  });

  if (p.lead) {
    g.append(
      svgEl('line', { x1: p.x, y1: p.y, x2: p.lead[0], y2: p.lead[1], class: 'pid-lead' }),
      // The tap: where on the process the reading is taken.
      svgEl('circle', { cx: p.lead[0], cy: p.lead[1], r: 2.2, class: 'pid-tap' })
    );
  }

  // The tile carries `pid.tag` when there is one: a stand that names its
  // transducers by function ("GN2 Bus PT") has ids too long for the tag row.
  // A tag that still runs long is set smaller rather than spilling past the
  // tile's edge; about 5.2 units a character at full size, so the width the
  // row has decides how many fit before it has to shrink.
  const tag = p.tag || sensor.id;
  const fits = Math.floor((w - 13) / 5.2);
  const tagSize = tag.length > fits ? Math.max(6, (8.5 * fits) / tag.length) : null;

  g.append(
    svgEl('rect', { x: x0, y: y0, width: w, height: h, rx: 3, class: 'pid-tile' }),
    svgEl('text', {
      x: x0 + 6, y: y0 + 11, class: 'pid-tag',
      style: tagSize ? `font-size: ${tagSize.toFixed(2)}px` : null,
    }, document.createTextNode(tag)),
    svgEl('text', { x: x0 + w - 6, y: y0 + 26, class: 'pid-reading', 'text-anchor': 'end' },
      svgEl('tspan', { id: `pir-${sensor.id}` }, document.createTextNode('––––')),
      svgEl('tspan', { class: 'pid-unit', dx: 2 }, document.createTextNode(sensor.units || ''))
    ),
    svgEl('path', { id: `pis-${sensor.id}`, class: 'pid-tile-trace', d: '' }),
    svgEl('title', {}, document.createTextNode(
      `${sensor.id} — ${sensor.name} (${sensor.units})${group ? ` · ${group.label}` : ''}`))
  );

  return g;
}

/** Box, in drawing units, that an instrument tile's trace is drawn into. */
export function tileTraceBox(sensor) {
  const w = sensor.pid.w ?? TILE.w;
  return { x: sensor.pid.x - w / 2 + 7, y: sensor.pid.y - TILE.h / 2 + 30, w: w - 13, h: 8 };
}

/**
 * The drawing's colour for a fluid: the theme token where the station has one
 * (LOX, fuel, nitrogen), else the colour the stand config gives it, else the
 * neutral ink.
 */
const FLUID_TOKENS = { lox: '--lox', fuel: '--fuel', n2: '--gn2', gn2: '--gn2' };
export function fluidColor(key, fluid) {
  const fallback = fluid?.color || 'var(--text-muted)';
  return FLUID_TOKENS[key] ? `var(${FLUID_TOKENS[key]}, ${fallback})` : fallback;
}

/** Process line. Returns {node, flowNode} — flowNode carries the flow dashes. */
export function renderPipe(pipe, fluidCfg) {
  const fluid = fluidCfg[pipe.fluid] || { width: 4 };
  const d = pipe.points.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt[0]},${pt[1]}`).join(' ');

  // The fluid colour rides in as a variable so the stylesheet decides how
  // much of it to show: a line at rest is drawn mostly grey, a live one in
  // full colour. Width is set by page-pid.js from `lineWidth()`.
  const base = svgEl('path', {
    d,
    class: 'pid-pipe',
    id: `pipe-${pipe.id}`,
    style: `--pipe-color: ${fluidColor(pipe.fluid, fluid)}; stroke-width: ${lineWidth(fluid)}px`,
    fill: 'none',
  });

  const flow = svgEl('path', {
    d,
    class: 'pid-flow',
    id: `flow-${pipe.id}`,
    style: `stroke-width: ${Math.max(1, lineWidth(fluid) - 0.5)}px`,
    fill: 'none',
    opacity: 0,
  });

  return { base, flow };
}

/**
 * Drawn line weight for a fluid. The config's `width` was set for heavy
 * 3-6px lines; the drawing now uses hairline process lines in the ratio the
 * config asks for -- a propellant run still reads heavier than a purge line,
 * just at roughly half the weight.
 */
export function lineWidth(fluid) {
  const w = Number(fluid?.width);
  return Math.max(1.5, (Number.isFinite(w) ? w : 4) * 0.45);
}

/** Small filled dot marking a tee, so branches read unambiguously. */
export function renderJunction(x, y, color) {
  return svgEl('circle', { cx: x, cy: y, r: 3, class: 'pid-junction', style: `--pipe-color:${color}` });
}
