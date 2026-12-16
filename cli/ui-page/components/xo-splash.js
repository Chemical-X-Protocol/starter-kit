/**
 * <xo-splash />: gallery-grade full-screen Chemical X art & mission splash page (#/splash).
 * 3-layer HTML5 <canvas> engine: Aurora Silk Plasma Waves + 3D-Projected Molecular Icosahedron Core + Depth Starfield.
 */
(() => {
  const PALETTE = ['#f43f85', '#38bdf8', '#a3e635', '#a855f7', '#fbbf24'];
  const AURORA_BANDS = [
    { color: 'rgba(244, 63, 133, 0.18)', yRatio: 0.34, amp: 70, freq: 0.0022, speed: 0.9, phase: 0 },
    { color: 'rgba(56, 189, 248, 0.16)', yRatio: 0.48, amp: 85, freq: 0.0018, speed: -0.7, phase: 1.8 },
    { color: 'rgba(168, 85, 247, 0.14)', yRatio: 0.56, amp: 60, freq: 0.0026, speed: 0.6, phase: 3.4 },
    { color: 'rgba(163, 230, 53, 0.11)', yRatio: 0.68, amp: 55, freq: 0.0020, speed: -0.5, phase: 5.1 }
  ];

  // Golden-ratio icosahedron vertices & edges for crisp 3D molecular core
  const PHI = (1 + Math.sqrt(5)) / 2;
  const RAW_VERTS = [
    [-1, PHI, 0], [1, PHI, 0], [-1, -PHI, 0], [1, -PHI, 0],
    [0, -1, PHI], [0, 1, PHI], [0, -1, -PHI], [0, 1, -PHI],
    [PHI, 0, -1], [PHI, 0, 1], [-PHI, 0, -1], [-PHI, 0, 1]
  ].map(([x, y, z]) => {
    const len = Math.hypot(x, y, z);
    return [x / len, y / len, z / len];
  });

  const ICO_EDGES = [];
  for (let i = 0; i < RAW_VERTS.length; i++) {
    for (let j = i + 1; j < RAW_VERTS.length; j++) {
      const [ax, ay, az] = RAW_VERTS[i];
      const [bx, by, bz] = RAW_VERTS[j];
      const isAdjacentVertex = Math.hypot(ax - bx, ay - by, az - bz) < 1.15;
      if (isAdjacentVertex) {
        ICO_EDGES.push([i, j]);
      }
    }
  }

  const BENTO_CARDS = [
    {
      num: '01 / PROJECT',
      tone: 'pink',
      text: 'Local SQLite AST index, single-gateway MCP server (chemx), and strict 500-line capsules.'
    },
    {
      num: '02 / PURPOSE',
      tone: 'cyan',
      text: 'Cut verification token burn by up to 99% and enforce gate honesty on shared main.'
    },
    {
      num: '03 / COMMUNITY',
      tone: 'lime',
      text: 'r/ChemX builders dogfooding multi-agent swarms and sharing real production benchmarks.'
    }
  ];

  const createStars = (width, height, count) => {
    const stars = [];
    for (let i = 0; i < count; i++) {
      stars.push({
        x: Math.random() * width,
        y: Math.random() * height,
        depth: 0.3 + Math.random() * 0.9,
        r: 0.9 + Math.random() * 1.8,
        color: PALETTE[i % PALETTE.length],
        phase: Math.random() * Math.PI * 2
      });
    }
    return stars;
  };

  const rotate3D = ([x, y, z], ax, ay, az) => {
    const cosX = Math.cos(ax), sinX = Math.sin(ax);
    const y1 = y * cosX - z * sinX;
    const z1 = y * sinX + z * cosX;

    const cosY = Math.cos(ay), sinY = Math.sin(ay);
    const x2 = x * cosY + z1 * sinY;
    const z2 = -x * sinY + z1 * cosY;

    const cosZ = Math.cos(az), sinZ = Math.sin(az);
    const x3 = x2 * cosZ - y1 * sinZ;
    const y3 = x2 * sinZ + y1 * cosZ;
    return [x3, y3, z2];
  };

  window.ChemxUi.components['xo-splash'] = {
    setup() {
      const { ref, computed, onMounted, onUnmounted } = Vue;
      const chemx = Vue.inject('chemx');
      const canvasRef = ref(null);
      const copied = ref(false);
      let rafId = 0;
      let copyTimer = null;
      let cleanupFns = [];

      const counts = computed(() => chemx.taskCounts.value || {});
      const doneCount = computed(() => Number(counts.value.done || 0).toLocaleString());
      const queuedCount = computed(() => Number(counts.value.queued || 0).toLocaleString());
      const agentCount = computed(() => Number(chemx.agents.value?.length || 0).toLocaleString());
      const tokenCount = computed(() => {
        const total = Number(chemx.telemetry?.value?.totalTokens || 0);
        const isAtLeastMillion = total >= 1_000_000;
        if (isAtLeastMillion) return (total / 1_000_000).toFixed(2) + 'M';
        return total.toLocaleString();
      });

      const go = (hash) => chemx.navigate(hash);
      const copyCmd = async () => {
        try {
          await navigator.clipboard.writeText('npx @chemx/starter-kit');
          copied.value = true;
          clearTimeout(copyTimer);
          copyTimer = setTimeout(() => { copied.value = false; }, 1600);
        } catch {
          copied.value = false;
        }
      };

      onMounted(() => {
        const canvas = canvasRef.value;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        let width = window.innerWidth;
        let height = window.innerHeight;
        let dpr = Math.min(window.devicePixelRatio || 1, 2);
        let stars = createStars(width, height, 72);
        const pointer = { nx: 0, ny: 0, tx: 0, ty: 0 };
        let t = 0;

        const resize = () => {
          width = window.innerWidth;
          height = window.innerHeight;
          dpr = Math.min(window.devicePixelRatio || 1, 2);
          canvas.width = Math.floor(width * dpr);
          canvas.height = Math.floor(height * dpr);
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          stars = createStars(width, height, 72);
        };

        const onMove = (ev) => {
          pointer.tx = (ev.clientX / Math.max(width, 1) - 0.5) * 2;
          pointer.ty = (ev.clientY / Math.max(height, 1) - 0.5) * 2;
        };

        resize();
        window.addEventListener('resize', resize);
        window.addEventListener('mousemove', onMove, { passive: true });
        cleanupFns = [
          () => window.removeEventListener('resize', resize),
          () => window.removeEventListener('mousemove', onMove)
        ];

        const drawAurora = () => {
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          for (const band of AURORA_BANDS) {
            const baseY = height * band.yRatio + pointer.ny * 18;
            ctx.beginPath();
            ctx.moveTo(0, height);
            for (let x = 0; x <= width + 40; x += 40) {
              const wave =
                Math.sin(x * band.freq + t * band.speed + band.phase) * band.amp +
                Math.cos(x * band.freq * 0.55 - t * band.speed * 0.7) * (band.amp * 0.45);
              ctx.lineTo(x, baseY + wave);
            }
            ctx.lineTo(width, height);
            ctx.closePath();
            const grad = ctx.createLinearGradient(0, baseY - band.amp, 0, baseY + band.amp * 2.2);
            grad.addColorStop(0, band.color);
            grad.addColorStop(1, 'transparent');
            ctx.fillStyle = grad;
            ctx.fill();
          }
          ctx.restore();
        };

        const drawMolecularCore = () => {
          const cx = width * 0.5 + pointer.nx * 28;
          const cy = height * 0.44 + pointer.ny * 20;
          const radius = Math.min(width, height) * 0.25;
          const focal = 3.2;

          // Subtle outer resonance rings
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          for (let r = 0; r < 2; r++) {
            const ringR = radius * (1.28 + r * 0.26) + Math.sin(t * 1.4 + r) * 6;
            ctx.beginPath();
            ctx.ellipse(cx, cy, ringR, ringR * 0.42, (r === 0 ? 0.35 : -0.35) + t * 0.12, 0, Math.PI * 2);
            ctx.strokeStyle = r === 0 ? 'rgba(56, 189, 248, 0.16)' : 'rgba(244, 63, 133, 0.14)';
            ctx.lineWidth = 1.25;
            ctx.stroke();
          }

          const ax = t * 0.42 + pointer.ny * 0.45;
          const ay = t * 0.58 + pointer.nx * 0.55;
          const az = t * 0.21;

          const projected = RAW_VERTS.map((v, idx) => {
            const [rx, ry, rz] = rotate3D(v, ax, ay, az);
            const scale = focal / (focal - rz);
            return {
              x: cx + rx * radius * scale,
              y: cy + ry * radius * scale,
              z: rz,
              scale,
              color: PALETTE[idx % PALETTE.length]
            };
          });

          // Wireframe energy edges
          for (const [i, j] of ICO_EDGES) {
            const a = projected[i];
            const b = projected[j];
            const depthAlpha = Math.max(0.08, Math.min(0.45, ((a.z + b.z) * 0.5 + 1.2) * 0.2));
            const edgeGrad = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
            edgeGrad.addColorStop(0, a.color);
            edgeGrad.addColorStop(1, b.color);
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.strokeStyle = edgeGrad;
            ctx.globalAlpha = depthAlpha;
            ctx.lineWidth = 1.4;
            ctx.stroke();
          }

          // Glowing 3D vertex nodes
          for (const p of projected) {
            const nodeR = 3.2 * p.scale;
            const halo = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, nodeR * 4.5);
            halo.addColorStop(0, p.color);
            halo.addColorStop(1, 'transparent');
            ctx.globalAlpha = Math.max(0.25, Math.min(0.85, (p.z + 1.3) * 0.38));
            ctx.fillStyle = halo;
            ctx.beginPath();
            ctx.arc(p.x, p.y, nodeR * 4.5, 0, Math.PI * 2);
            ctx.fill();

            ctx.globalAlpha = 0.95;
            ctx.fillStyle = '#f8fafc';
            ctx.beginPath();
            ctx.arc(p.x, p.y, nodeR * 0.65, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        };

        const drawStars = () => {
          ctx.save();
          for (const s of stars) {
            s.y -= 0.22 * s.depth;
            s.x += Math.sin(t + s.phase) * 0.14 * s.depth;
            const isAboveTopEdge = s.y < -12;
            if (isAboveTopEdge) { s.y = height + 12; s.x = Math.random() * width; }
            const alpha = 0.25 + (Math.sin(t * 2.2 + s.phase) * 0.5 + 0.5) * 0.55;
            ctx.globalAlpha = alpha;
            ctx.fillStyle = s.color;
            ctx.beginPath();
            ctx.arc(s.x + pointer.nx * 14 * s.depth, s.y + pointer.ny * 10 * s.depth, s.r, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        };

        const renderFrame = () => {
          t += 0.014;
          pointer.nx += (pointer.tx - pointer.nx) * 0.06;
          pointer.ny += (pointer.ty - pointer.ny) * 0.06;

          ctx.clearRect(0, 0, width, height);
          const bg = ctx.createRadialGradient(width * 0.5, height * 0.42, 30, width * 0.5, height * 0.5, Math.max(width, height) * 0.85);
          bg.addColorStop(0, '#181126');
          bg.addColorStop(0.55, '#0b1020');
          bg.addColorStop(1, '#070a12');
          ctx.fillStyle = bg;
          ctx.fillRect(0, 0, width, height);

          drawAurora();
          drawStars();
          drawMolecularCore();

          rafId = window.requestAnimationFrame(renderFrame);
        };

        renderFrame();
      });

      onUnmounted(() => {
        if (rafId) window.cancelAnimationFrame(rafId);
        clearTimeout(copyTimer);
        cleanupFns.forEach((fn) => fn());
      });

      return {
        canvasRef, copied, bentoCards: BENTO_CARDS,
        doneCount, queuedCount, agentCount, tokenCount,
        go, copyCmd
      };
    },
    template: `
      <section class="xo-splash" aria-label="Chemical X Splash Page">
        <canvas ref="canvasRef" class="xo-splash__canvas" aria-hidden="true" />
        <div class="xo-splash__ribbon" aria-hidden="true" />

        <div class="xo-splash__stage">
          <header class="xo-splash__pillnav">
            <div class="xo-splash__brand">
              <span class="xo-splash__logo" aria-hidden="true">
                <svg width="20" height="20" viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <defs>
                    <linearGradient id="splashFullX" x1="20" y1="20" x2="100" y2="100" gradientUnits="userSpaceOnUse">
                      <stop offset="0%" stop-color="#f43f85"/>
                      <stop offset="50%" stop-color="#38bdf8"/>
                      <stop offset="100%" stop-color="#a3e635"/>
                    </linearGradient>
                  </defs>
                  <path d="M26 26L94 94M94 26L26 94" stroke="url(#splashFullX)" stroke-width="18" stroke-linecap="round"/>
                </svg>
              </span>
              <span class="xo-splash__wordmark">CHEMICAL X</span>
              <a class="xo-splash__pill" href="https://www.reddit.com/r/ChemX/" target="_blank" rel="noopener noreferrer">r/ChemX</a>
              <span class="xo-splash__live"><span class="xo-splash__live-dot" />LIVE</span>
            </div>

            <div class="xo-splash__nav-actions">
              <button type="button" class="xo-splash__btn xo-splash__btn--ghost" @click="go('#/tasks')">Tasks</button>
              <button type="button" class="xo-splash__btn xo-splash__btn--primary" @click="go('#/overview')">Enter Board &rarr;</button>
            </div>
          </header>

          <main class="xo-splash__center">
            <div class="xo-splash__eyebrow">CHEMICAL X PROTOCOL &bull; THE SECRET SAUCE TO VIBE CODING</div>
            <h1 class="xo-splash__headline">
              <span class="xo-splash__headline-top">MOLECULAR</span>
              <span class="xo-splash__headline-accent">SWARM ARCHITECTURE.</span>
            </h1>
            <p class="xo-splash__lede">
              One local SQLite board on <code>main</code>. Failures-only AST verification. Zero-conflict multi-agent coordination.
            </p>

            <div class="xo-splash__cta-row">
              <button type="button" class="xo-splash__btn xo-splash__btn--primary xo-splash__btn--lg" @click="go('#/overview')">
                Enter Swarm Board &rarr;
              </button>
              <button type="button" class="xo-splash__cmd" @click="copyCmd" :title="copied ? 'Copied!' : 'Copy install command'">
                <span class="xo-splash__cmd-prompt">$</span>
                <code>npx @chemx/starter-kit</code>
                <span class="xo-splash__cmd-state">{{ copied ? 'Copied' : 'Copy' }}</span>
              </button>
              <a class="xo-splash__btn xo-splash__btn--ghost xo-splash__btn--lg" href="https://www.reddit.com/r/ChemX/" target="_blank" rel="noopener noreferrer">
                Join r/ChemX &rarr;
              </a>
            </div>
          </main>

          <footer class="xo-splash__bento" aria-label="Project pillars and live metrics">
            <article v-for="card in bentoCards" :key="card.num" class="xo-splash__bcard" :class="'xo-splash__bcard--' + card.tone">
              <div class="xo-splash__bcard-head">
                <span class="xo-splash__bcard-dot" />
                <span class="xo-splash__bcard-num">{{ card.num }}</span>
              </div>
              <p class="xo-splash__bcard-text">{{ card.text }}</p>
            </article>

            <button type="button" class="xo-splash__bcard xo-splash__bcard--gold xo-splash__bcard--stats" @click="go('#/overview')">
              <div class="xo-splash__bcard-head">
                <span class="xo-splash__bcard-dot" />
                <span class="xo-splash__bcard-num">04 / LIVE BOARD</span>
              </div>
              <div class="xo-splash__mini-stats">
                <div><strong class="xo-splash__val--lime x-num">{{ doneCount }}</strong><span>Done</span></div>
                <div><strong class="xo-splash__val--cyan x-num">{{ queuedCount }}</strong><span>Queued</span></div>
                <div><strong class="xo-splash__val--pink x-num">{{ tokenCount }}</strong><span>Tokens</span></div>
                <div><strong class="xo-splash__val--gold x-num">{{ agentCount }}</strong><span>Agents</span></div>
              </div>
            </button>
          </footer>
        </div>
      </section>
    `
  };
})();
