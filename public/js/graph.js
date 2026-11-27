/**
 * 提交树布局 + SVG 渲染
 * 思路和 gitk 一样：维护一组"泳道（lane）"，每条 lane 记住它正在等待出现的提交 sha。
 * 按时间倒序遍历提交时：
 *   - 提交已在某条 lane 上 → 该 lane 就是它的位置（分支延续）
 *   - 不在任何 lane 上 → 它就是某个分支的最新提交，占用最左边的空 lane
 *   - 处理它的 parents：第一父继承当前 lane，其余父各自占新 lane（分叉），
 *     如果某个父已经在别的 lane 上等待（合并进来的分支），就直接连过去（合并）
 */

const ROW_H = 30;
const LANE_W = 16;
const PAD_X = 15;
const NODE_R = 4;

const PALETTE = [
  '#4c8dff', // 蓝
  '#7ee787', // 绿
  '#f0b429', // 黄
  '#ff7b72', // 红
  '#c297ff', // 紫
  '#39d0d0', // 青
  '#ff9e64', // 橙
  '#79c0ff', // 浅蓝
  '#d2a8ff', // 淡紫
  '#56d364', // 亮绿
  '#e3b341', // 金
  '#ffa198', // 浅红
];

function laneColor(index) {
  return PALETTE[index % PALETTE.length];
}

function firstFree(lanes) {
  const i = lanes.indexOf(null);
  return i === -1 ? lanes.length : i;
}

function nextColorIndex(laneColors) {
  const used = new Set();
  for (const c of laneColors) if (c !== null && c !== undefined) used.add(c);
  let i = 0;
  while (used.has(i)) i += 1;
  return i;
}

/**
 * @param {Array} commits 按时间倒序（GitHub API 的顺序），元素需含 sha / parents
 * @returns {{rows: Array, laneCount: number}}
 */
function layoutCommits(commits) {
  const lanes = []; // lane -> 等待中的 sha | null
  const colors = []; // lane -> 颜色索引
  const rows = [];
  let laneCount = 1;

  // 只有出现在本次结果里的提交才一定值得占泳道，否则（按作者过滤、或翻到第 100 条的边界）
  // 每个合并提交都会开一条永远等不到的泳道，树会被撑成几十条斜线。
  const known = new Set(commits.map((c) => c.sha));
  // 但也不能完全不给父提交留位置：分支 tip 的提交时间可能排在 100 条之外，
  // 不留泳道的话它出现时就成了一个孤零零的点。折中：留位置，但总数封顶。
  const MAX_LANES = 6;
  const activeLanes = () => lanes.reduce((n, s) => n + (s ? 1 : 0), 0);

  for (const c of commits) {
    const prev = lanes.slice();
    const prevColors = colors.slice();

    let lane = lanes.indexOf(c.sha);
    const isHead = lane === -1;
    if (isHead) {
      lane = firstFree(lanes);
      lanes[lane] = c.sha;
      colors[lane] = nextColorIndex(prevColors);
    }

    const color = colors[lane];
    const hasIncoming = prev[lane] === c.sha;
    lanes[lane] = null;

    const links = [];
    const parents = Array.isArray(c.parents) ? c.parents : [];

    parents.forEach((p, i) => {
      const existing = lanes.indexOf(p);
      if (existing !== -1) {
        // 父提交已经在别的 lane 上等着了 → 合并线
        links.push({ to: existing, kind: 'merge', color: colors[existing] });
        return;
      }
      if (i === 0) {
        // 第一父：可追溯就继承当前泳道，否则原地画一小段淡出
        if (known.has(p)) {
          lanes[lane] = p;
          colors[lane] = color;
          links.push({ to: lane, kind: 'straight', color });
        } else {
          links.push({ to: lane, kind: 'dangling', color });
        }
        return;
      }
      // 其余父：分出一条新泳道（分支）。超过上限就只画一小段，避免泳道爆炸
      if (activeLanes() < MAX_LANES) {
        const j = firstFree(lanes);
        lanes[j] = p;
        colors[j] = nextColorIndex(colors);
        links.push({ to: j, kind: 'branch', color: colors[j] });
      } else {
        links.push({ to: lane + 1, kind: 'dangling', color });
      }
    });

    // 尾部空 lane 收拾掉
    while (lanes.length && lanes[lanes.length - 1] === null) {
      lanes.pop();
      colors.pop();
    }

    laneCount = Math.max(laneCount, prev.length, lanes.length, lane + 1);

    rows.push({
      commit: c,
      lane,
      color,
      isHead,
      hasIncoming,
      prev,
      prevColors,
      next: lanes.slice(),
      nextColors: colors.slice(),
      links,
    });
  }

  return { rows, laneCount };
}

function laneX(lane) {
  return PAD_X + lane * LANE_W + LANE_W / 2;
}

/**
 * 生成整棵树的 SVG。返回字符串，由调用方塞进容器。
 */
function commitGraphSvg(rows, { selectedSha = null } = {}) {
  const maxLane = rows.reduce(
    (m, r) => Math.max(m, r.lane, r.prev.length, r.next.length, ...r.links.map((l) => l.to)),
    0
  );
  const width = PAD_X * 2 + (maxLane + 1) * LANE_W;
  const height = rows.length * ROW_H;

  const out = [];
  // 注意：这里收的是颜色值（#rrggbb），不是泳道索引，别再套一层 laneColor
  const stroke = (color) => `stroke="${color}" stroke-linecap="round" fill="none"`;

  rows.forEach((row, i) => {
    const y0 = i * ROW_H;
    const yc = y0 + ROW_H / 2;
    const y1 = y0 + ROW_H;
    const x = laneX(row.lane);

    // 1) 穿过整行的泳道（本行没有消费掉的）
    row.prev.forEach((sha, lane) => {
      if (!sha || sha === row.commit.sha) return;
      const color = laneColor(row.prevColors[lane] ?? lane);
      out.push(
        `<path d="M${laneX(lane)} ${y0} L${laneX(lane)} ${y1}" ${stroke(color)} stroke-width="1.7" opacity=".55"/>`
      );
    });

    // 2) 进入本行节点的线
    if (row.hasIncoming) {
      out.push(
        `<path d="M${x} ${y0} L${x} ${yc}" ${stroke(laneColor(row.color))} stroke-width="1.9" opacity=".8"/>`
      );
    }

    // 3) 从节点连向父提交
    for (const link of row.links) {
      const x1 = laneX(link.to);
      const color = laneColor(link.color ?? row.color);
      if (link.kind === 'dangling') {
        // 父提交不在当前结果集里：线向右下延伸一段就淡出，表示"历史还没加载到这儿"
        const span = y1 - yc;
        const d = x1 === x
          ? `M${x} ${yc} L${x} ${y1}`
          : `M${x} ${yc} C${x} ${yc + span * 0.55} ${x1} ${y1 - span * 0.55} ${x1} ${y1}`;
        out.push(
          `<path d="${d}" stroke="${laneColor(row.color)}" stroke-width="1.7" fill="none" opacity=".5"/>`
        );
        continue;
      }
      if (x1 === x) {
        out.push(`<path d="M${x} ${yc} L${x} ${y1}" ${stroke(color)} stroke-width="1.9"/>`);
      } else {
        const span = y1 - yc;
        out.push(
          `<path d="M${x} ${yc} C${x} ${yc + span * 0.55} ${x1} ${y1 - span * 0.55} ${x1} ${y1}" ${stroke(
            color
          )} stroke-width="1.9"/>`
        );
      }
    }

    // 4) 节点
    const selected = row.commit.sha === selectedSha;
    const color = laneColor(row.color);
    out.push(
      `<circle class="gnode${selected ? ' is-selected' : ''}" data-sha="${row.commit.sha}" cx="${x}" cy="${yc}" r="${selected ? NODE_R + 1.4 : NODE_R}" fill="${color}" stroke="var(--graph-node-ring)" stroke-width="1.6"/>`
    );
  });

  return {
    svg: `<svg class="graph-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">${out.join('')}</svg>`,
    width,
    height,
  };
}
