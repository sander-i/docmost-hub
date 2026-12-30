/**
 * 语雀 lakeboard（画板 / 流程图 / 思维导图）-> draw.io mxGraph XML
 *
 * 保留流程图的坐标、尺寸、形状与连线；思维导图无语雀坐标，按径向布局计算。
 * 输出可直接嵌入 draw.io 的 <mxfile> 文本。
 */

type BoardNode = {
  id: string;
  type?: string;
  shape?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotate?: number;
  html?: string;
  fill?: { color?: string };
  stroke?: { color?: string; width?: number } | string;
  border?: { fill?: string; stroke?: string; shape?: string; 'stroke-width'?: number };
  treeEdge?: { stroke?: string };
  round?: number;
  children?: BoardNode[];
  source?: { id?: string; connection?: string };
  target?: { id?: string; marker?: string; connection?: string };
};

const XML_ESCAPE: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

function escapeXml(input: string): string {
  return String(input ?? '').replace(/[&<>"']/g, (ch) => XML_ESCAPE[ch]);
}

function plainText(html: string | undefined): string {
  return String(html ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .split('')
    .filter((c) => {
      const n = c.codePointAt(0) as number;
      return !(
        (n >= 0x200b && n <= 0x200f) ||
        n === 0x2028 ||
        n === 0x2029 ||
        n === 0xfeff
      );
    })
    .join('')
    .trim();
}

function strokeOf(node: BoardNode): { color: string; width: number } {
  const stroke: any = node.stroke;
  if (stroke && typeof stroke === 'object') {
    return {
      color: stroke.color || '#000000',
      width: Number(stroke.width) > 0 ? Number(stroke.width) : 1,
    };
  }
  return { color: '#000000', width: 1 };
}

function shapeStyle(node: BoardNode): string {
  const shape = String(node.shape || '').toLowerCase();
  const fill = node.fill?.color || '#FFFFFF';
  const stroke = strokeOf(node);

  let base: string;
  if (
    shape === 'start-end' ||
    shape === 'start' ||
    shape === 'end' ||
    shape.includes('terminal') ||
    shape.includes('capsule')
  ) {
    // 语雀的起止节点：胶囊形
    base = 'rounded=1;arcSize=50;whiteSpace=wrap;html=1;';
  } else if (
    shape === 'decision' ||
    shape.includes('diamond') ||
    shape.includes('rhombus')
  ) {
    base = 'rhombus;whiteSpace=wrap;html=1;';
  } else if (shape.includes('ellipse') || shape.includes('circle')) {
    base = 'ellipse;whiteSpace=wrap;html=1;';
  } else if (shape.includes('rounded')) {
    base = 'rounded=1;whiteSpace=wrap;html=1;';
  } else {
    base = 'rounded=0;whiteSpace=wrap;html=1;';
  }

  return (
    base +
    `fillColor=${fill};strokeColor=${stroke.color};strokeWidth=${stroke.width};` +
    (node.rotate ? `rotation=${node.rotate};` : '')
  );
}

function vertex(
  id: string,
  label: string,
  style: string,
  x: number,
  y: number,
  width: number,
  height: number,
): string {
  return (
    `<mxCell id="${escapeXml(id)}" value="${escapeXml(label)}" style="${style}" vertex="1" parent="1">` +
    `<mxGeometry x="${round(x)}" y="${round(y)}" width="${round(width)}" height="${round(height)}" as="geometry"/>` +
    `</mxCell>`
  );
}

function edge(
  id: string,
  style: string,
  source: string,
  target: string,
  label = '',
): string {
  return (
    `<mxCell id="${escapeXml(id)}" value="${escapeXml(label)}" style="${style}" edge="1" parent="1" ` +
    `source="${escapeXml(source)}" target="${escapeXml(target)}">` +
    `<mxGeometry relative="1" as="geometry"/></mxCell>`
  );
}

function round(n: number): number {
  return Math.round(Number.isFinite(n) ? n : 0);
}

function wrapMxfile(cells: string[], pageWidth: number, pageHeight: number): string {
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<mxfile host="docmost" agent="yuque-import" version="24.0.0" type="device">' +
    '<diagram id="yuque-1" name="Page-1">' +
    `<mxGraphModel dx="${pageWidth}" dy="${pageHeight}" grid="1" gridSize="10" guides="1" ` +
    'tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" ' +
    `pageWidth="${pageWidth}" pageHeight="${pageHeight}" math="0" shadow="0">` +
    '<root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
    cells.join('') +
    '</root></mxGraphModel></diagram></mxfile>';

  return asciiOnly(xml);
}

/**
 * drawio 的嵌入加载链对非 ASCII 字符会按 latin1 解码，中文会变成 mojibake。
 * 把非 ASCII 全部写成 XML 数字实体后，整个文档是纯 ASCII，任何解码路径都正确。
 */
function asciiOnly(input: string): string {
  let out = '';
  for (const ch of input) {
    const code = ch.codePointAt(0) as number;
    out += code > 0x7f ? `&#x${code.toString(16)};` : ch;
  }
  return out;
}

/** 流程图 / 画板：保留原始坐标与连线 */
function flowchartCells(nodes: BoardNode[]): {
  cells: string[];
  width: number;
  height: number;
} {
  const geom = nodes.filter((n) => n.type === 'geometry');
  const lines = nodes.filter((n) => n.type === 'line');

  const xs = geom.map((n) => n.x ?? 0);
  const ys = geom.map((n) => n.y ?? 0);
  const minX = Math.min(...xs, 0);
  const minY = Math.min(...ys, 0);
  const padding = 60;
  const shiftX = -minX + padding;
  const shiftY = -minY + padding;

  const cells: string[] = [];
  const idMap = new Map<string, string>();

  geom.forEach((node, index) => {
    const cellId = `n${index + 1}`;
    idMap.set(node.id, cellId);
    cells.push(
      vertex(
        cellId,
        plainText(node.html),
        shapeStyle(node),
        (node.x ?? 0) + shiftX,
        (node.y ?? 0) + shiftY,
        node.width ?? 120,
        node.height ?? 60,
      ),
    );
  });

  const geometryById = new Map(geom.map((n) => [n.id, n]));

  lines.forEach((line, index) => {
    const source = line.source?.id ? idMap.get(line.source.id) : undefined;
    const target = line.target?.id ? idMap.get(line.target.id) : undefined;
    if (!source || !target) return;
    const arrow = line.target?.marker ? 'endArrow=classic;' : 'endArrow=none;';
    const ports = portsFor(
      line.source?.connection,
      line.target?.connection,
      line.source?.id ? geometryById.get(line.source.id) : undefined,
      line.target?.id ? geometryById.get(line.target.id) : undefined,
    );
    const style = `edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;${arrow}${ports}strokeColor=${strokeOf(line).color};strokeWidth=${strokeOf(line).width};`;
    cells.push(
      edge(
        `e${index + 1}`,
        style,
        source,
        target,
        plainText(line.html),
      ),
    );
  });

  const maxX = Math.max(
    ...geom.map((n) => (n.x ?? 0) + (n.width ?? 120)),
    0,
  );
  const maxY = Math.max(
    ...geom.map((n) => (n.y ?? 0) + (n.height ?? 60)),
    0,
  );

  return {
    cells,
    width: Math.max(800, maxX + shiftX + padding),
    height: Math.max(600, maxY + shiftY + padding),
  };
}

const SIDE_PORTS: Record<string, { x: number; y: number }> = {
  E: { x: 1, y: 0.5 },
  W: { x: 0, y: 0.5 },
  S: { x: 0.5, y: 1 },
  N: { x: 0.5, y: 0 },
};

function portsFor(
  sourceConnection: string | undefined,
  targetConnection: string | undefined,
  a?: BoardNode,
  b?: BoardNode,
): string {
  const sourceSide = SIDE_PORTS[String(sourceConnection || '').toUpperCase()];
  const targetSide = SIDE_PORTS[String(targetConnection || '').toUpperCase()];

  if (sourceSide && targetSide) {
    return (
      `exitX=${sourceSide.x};exitY=${sourceSide.y};` +
      `entryX=${targetSide.x};entryY=${targetSide.y};`
    );
  }

  if (!a || !b) return '';

  const acx = (a.x ?? 0) + (a.width ?? 120) / 2;
  const acy = (a.y ?? 0) + (a.height ?? 60) / 2;
  const bcx = (b.x ?? 0) + (b.width ?? 120) / 2;
  const bcy = (b.y ?? 0) + (b.height ?? 60) / 2;
  const dx = bcx - acx;
  const dy = bcy - acy;

  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? 'exitX=1;exitY=0.5;entryX=0;entryY=0.5;'
      : 'exitX=0;exitY=0.5;entryX=1;entryY=0.5;';
  }
  return dy >= 0
    ? 'exitX=0.5;exitY=1;entryX=0.5;entryY=0;'
    : 'exitX=0.5;exitY=0;entryX=0.5;entryY=1;';
}

/** 思维导图：左→右层级树布局，接近语雀的展开方式（导出包里没有子节点坐标） */
function mindmapCells(root: BoardNode): {
  cells: string[];
  width: number;
  height: number;
} {
  const vertices: string[] = [];
  const edges: string[] = [];
  let counter = 0;

  const textOf = (node: BoardNode) => plainText(node.html);
  const sizeOf = (label: string): { w: number; h: number } => {
    const len = Math.max(label.length, 2);
    return { w: Math.max(110, Math.min(280, len * 16 + 32)), h: 40 };
  };

  const LEVEL_GAP = 90;
  const ROW_GAP = 18;

  const maxWidthByDepth: number[] = [];
  const walkSizes = (node: BoardNode, depth: number) => {
    const { w } = sizeOf(textOf(node));
    maxWidthByDepth[depth] = Math.max(maxWidthByDepth[depth] || 0, w);
    for (const child of node.children || []) walkSizes(child, depth + 1);
  };
  walkSizes(root, 0);

  const xAt = (depth: number) => {
    let x = 0;
    for (let i = 0; i < depth; i++) x += maxWidthByDepth[i] + LEVEL_GAP;
    return x;
  };

  let rowCursor = 0;

  const place = (
    node: BoardNode,
    depth: number,
    inheritedColor?: string,
  ): { centerY: number; cellId: string } => {
    const cellId = `m${++counter}`;
    const label = textOf(node);
    const children = node.children || [];
    const border: any = node.border || {};
    const isCapsule = String(border.shape || '').toLowerCase() === 'capsule';

    const { w } = sizeOf(label);
    const h = isCapsule ? 34 : 40;

    const childResults = children.map((child) =>
      place(
        child,
        depth + 1,
        child.treeEdge?.stroke || inheritedColor || '#A287E1',
      ),
    );

    let centerY: number;
    if (!childResults.length) {
      centerY = rowCursor * (h + ROW_GAP) + h / 2;
      rowCursor += 1;
    } else {
      centerY =
        (childResults[0].centerY +
          childResults[childResults.length - 1].centerY) /
        2;
    }

    const fill = border.fill || (depth === 0 ? '#F5F5F5' : '#FFFFFF');
    const rawStroke = border.stroke;
    const stroke =
      rawStroke && rawStroke !== 'transparent'
        ? rawStroke
        : depth === 0
          ? '#666666'
          : '#999999';
    const strokeWidth =
      Number(border['stroke-width']) || (depth === 0 ? 2 : 1);
    const shapeBase = isCapsule
      ? 'rounded=1;arcSize=50;'
      : depth === 0
        ? 'rounded=1;'
        : 'rounded=0;';

    const style =
      `${shapeBase}whiteSpace=wrap;html=1;fillColor=${fill};` +
      `strokeColor=${stroke};strokeWidth=${strokeWidth};` +
      (depth === 0 ? 'fontStyle=1;' : '');

    vertices.push(
      vertex(cellId, label, style, xAt(depth), centerY - h / 2, w, h),
    );

    for (let index = 0; index < childResults.length; index++) {
      const childColor =
        children[index]?.treeEdge?.stroke ||
        inheritedColor ||
        '#A287E1';

      edges.push(
        edge(
          `me${edges.length + 1}`,
          'edgeStyle=orthogonalEdgeStyle;curved=1;rounded=1;html=1;endArrow=none;' +
            'exitX=1;exitY=0.5;entryX=0;entryY=0.5;' +
            `strokeColor=${childColor};strokeWidth=2;`,
          cellId,
          childResults[index].cellId,
        ),
      );
    }

    return { centerY, cellId };
  };

  place(root, 0);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const cell of vertices) {
    const geo = cell.match(
      /<mxGeometry x="(-?\d+)" y="(-?\d+)" width="(\d+)" height="(\d+)"/,
    );
    if (!geo) continue;
    const [x, y, w, h] = [
      Number(geo[1]),
      Number(geo[2]),
      Number(geo[3]),
      Number(geo[4]),
    ];
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w);
    maxY = Math.max(maxY, y + h);
  }

  const pad = 40;
  const dx = pad - (Number.isFinite(minX) ? minX : 0);
  const dy = pad - (Number.isFinite(minY) ? minY : 0);

  const shifted = vertices.map((cell) =>
    cell.replace(
      /<mxGeometry x="(-?\d+)" y="(-?\d+)"/,
      (_m, x, y) => `<mxGeometry x="${Number(x) + dx}" y="${Number(y) + dy}"`,
    ),
  );

  return {
    cells: [...shifted, ...edges],
    width: Math.max(800, (Number.isFinite(maxX) ? maxX - minX : 800) + pad * 2),
    height: Math.max(600, (Number.isFinite(maxY) ? maxY - minY : 600) + pad * 2),
  };
}


export function boardToDrawioXml(diagramData: any): string | null {
  const nodes: BoardNode[] = diagramData?.body || [];
  if (!nodes.length) return null;

  const mindmapRoot = nodes.find((n) => n.type === 'mindmap');
  if (mindmapRoot) {
    const { cells, width, height } = mindmapCells(mindmapRoot);
    return cells.length ? wrapMxfile(cells, width, height) : null;
  }

  const geom = nodes.filter((n) => n.type === 'geometry');
  if (!geom.length) return null;

  const { cells, width, height } = flowchartCells(nodes);
  return cells.length ? wrapMxfile(cells, width, height) : null;
}

/** Docmost 的 drawio 附件是「SVG 内嵌 base64 mxfile」。
 *  只嵌入数据会让页面上的 <img> 显示空白，所以要把图形也画进 SVG 当预览。 */
export function drawioXmlToSvg(drawioXml: string): Buffer {
  const base64 = Buffer.from(drawioXml, 'utf8').toString('base64');
  const { width, height } = readPageSize(drawioXml);
  const preview = renderPreviewSvg(drawioXml, width, height);

  const svg =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
    `width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" ` +
    `content="${base64}">` +
    preview +
    '</svg>';
  return Buffer.from(svg, 'utf8');
}

function readPageSize(xml: string): { width: number; height: number } {
  const m = xml.match(/<mxGraphModel[^>]*pageWidth="(\d+)"[^>]*pageHeight="(\d+)"/);
  if (!m) return { width: 800, height: 600 };
  return { width: Number(m[1]) || 800, height: Number(m[2]) || 600 };
}

function readAttr(input: string, name: string): string {
  const m = input.match(new RegExp(`${name}="([^"]*)"`));
  return m ? m[1] : '';
}

function renderPreviewSvg(xml: string, pageWidth: number, pageHeight: number): string {
  type Box = {
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
    label: string;
    fill: string;
    stroke: string;
    kind: 'rect' | 'rounded' | 'ellipse' | 'rhombus' | 'stadium';
  };
  type Link = {
    source: string;
    target: string;
    arrow: boolean;
    stroke: string;
    label: string;
    curved: boolean;
    exitX: number;
    exitY: number;
    entryX: number;
    entryY: number;
  };

  const boxes = new Map<string, Box>();
  const links: Link[] = [];

  const cellRe = /<mxCell ([^>]*?)\/?>(?:<mxGeometry ([^>]*?)\/>)?/g;
  let match: RegExpExecArray | null;

  while ((match = cellRe.exec(xml))) {
    const attrs = match[1];
    const geometry = match[2] || '';
    const id = readAttr(attrs, 'id');
    const value = decodeXml(readAttr(attrs, 'value'));
    const style = readAttr(attrs, 'style');

    if (/vertex="1"/.test(attrs)) {
      boxes.set(id, {
        id,
        x: Number(readAttr(geometry, 'x')) || 0,
        y: Number(readAttr(geometry, 'y')) || 0,
        w: Number(readAttr(geometry, 'width')) || 120,
        h: Number(readAttr(geometry, 'height')) || 60,
        label: value,
        fill: readStyleColor(style, 'fillColor', '#ffffff'),
        stroke: readStyleColor(style, 'strokeColor', '#333333'),
        kind: /rhombus/.test(style)
          ? 'rhombus'
          : /ellipse/.test(style)
            ? 'ellipse'
            : /arcSize=50/.test(style)
              ? 'stadium'
              : /rounded=1/.test(style)
                ? 'rounded'
                : 'rect',
      });
    } else if (/edge="1"/.test(attrs)) {
      const source = readAttr(attrs, 'source');
      const target = readAttr(attrs, 'target');
      if (!source || !target) continue;
      links.push({
        source,
        target,
        arrow: /endArrow=classic/.test(style),
        stroke: readStyleColor(style, 'strokeColor', '#999999'),
        label: value,
        curved: /curved=1/.test(style),
        exitX: readStyleNumber(style, 'exitX', 0.5),
        exitY: readStyleNumber(style, 'exitY', 0.5),
        entryX: readStyleNumber(style, 'entryX', 0.5),
        entryY: readStyleNumber(style, 'entryY', 0.5),
      });
    }
  }

  const parts: string[] = [
    '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" ' +
      'markerWidth="6" markerHeight="6" orient="auto-start-reverse">' +
      '<path d="M 0 0 L 10 5 L 0 10 z" fill="#555555"/></marker></defs>',
  ];

  for (const link of links) {
    const from = boxes.get(link.source);
    const to = boxes.get(link.target);
    if (!from || !to) continue;

    const x1 = from.x + from.w * link.exitX;
    const y1 = from.y + from.h * link.exitY;
    const x2 = to.x + to.w * link.entryX;
    const y2 = to.y + to.h * link.entryY;

    const sHoriz = link.exitX !== 0.5;
    const eHoriz = link.entryX !== 0.5;

    let points: [number, number][];
    if (sHoriz && eHoriz) {
      const midX = (x1 + x2) / 2;
      points = [
        [x1, y1],
        [midX, y1],
        [midX, y2],
        [x2, y2],
      ];
    } else if (!sHoriz && !eHoriz) {
      const midY = (y1 + y2) / 2;
      points = [
        [x1, y1],
        [x1, midY],
        [x2, midY],
        [x2, y2],
      ];
    } else if (sHoriz && !eHoriz) {
      points = [
        [x1, y1],
        [x2, y1],
        [x2, y2],
      ];
    } else {
      points = [
        [x1, y1],
        [x1, y2],
        [x2, y2],
      ];
    }

    const pointString = points
      .map(([px, py]) => `${Math.round(px)},${Math.round(py)}`)
      .join(' ');

    if (link.curved) {
      const cdx = Math.max(40, Math.abs(x2 - x1) / 2);
      parts.push(
        `<path d="M${Math.round(x1)},${Math.round(y1)} ` +
          `C${Math.round(x1 + cdx)},${Math.round(y1)} ` +
          `${Math.round(x2 - cdx)},${Math.round(y2)} ` +
          `${Math.round(x2)},${Math.round(y2)}" ` +
          `fill="none" stroke="${escapeXml(link.stroke)}" stroke-width="2"` +
          `${link.arrow ? ' marker-end="url(#arrow)"' : ''}/>`,
      );
    } else {
      parts.push(
        `<polyline points="${pointString}" fill="none" stroke="${escapeXml(link.stroke)}" ` +
          `stroke-width="1.5"${link.arrow ? ' marker-end="url(#arrow)"' : ''}/>`,
      );
    }

    if (link.label) {
      const a = points[Math.floor((points.length - 1) / 2)];
      const b = points[Math.ceil((points.length - 1) / 2)];
      const labelX = (a[0] + b[0]) / 2;
      const labelY = (a[1] + b[1]) / 2;
      parts.push(
        `<text x="${Math.round(labelX)}" y="${Math.round(labelY) - 6}" ` +
          `text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" ` +
          `font-size="12" fill="#444444" stroke="#ffffff" stroke-width="3" ` +
          `paint-order="stroke">${escapeXml(link.label)}</text>`,
      );
    }
  }

  for (const box of boxes.values()) {
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    const fill = escapeXml(box.fill);
    const stroke = escapeXml(box.stroke);

    if (box.kind === 'ellipse') {
      parts.push(
        `<ellipse cx="${cx}" cy="${cy}" rx="${box.w / 2}" ry="${box.h / 2}" ` +
          `fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>`,
      );
    } else if (box.kind === 'rhombus') {
      parts.push(
        `<polygon points="${cx},${box.y} ${box.x + box.w},${cy} ${cx},${box.y + box.h} ${box.x},${cy}" ` +
          `fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>`,
      );
    } else {
      const radius =
        box.kind === 'stadium' ? box.h / 2 : box.kind === 'rounded' ? 8 : 2;
      parts.push(
        `<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="${radius}" ` +
          `fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>`,
      );
    }

    if (!box.label) continue;

    const lines = wrapLabel(box.label, Math.max(6, Math.floor(box.w / 14)));
    const lineHeight = 16;
    const startY = box.y + box.h / 2 - ((lines.length - 1) * lineHeight) / 2;
    lines.forEach((line, index) => {
      parts.push(
        `<text x="${box.x + box.w / 2}" y="${startY + index * lineHeight}" ` +
          `text-anchor="middle" dominant-baseline="middle" ` +
          `font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" ` +
          `font-size="13" fill="#262626">${escapeXml(line)}</text>`,
      );
    });
  }

  const bg = `<rect x="0" y="0" width="${pageWidth}" height="${pageHeight}" fill="#ffffff"/>`;
  return bg + parts.join('');
}

function readStyleColor(style: string, key: string, fallback: string): string {
  const m = style.match(new RegExp(`${key}=([^;]+)`));
  return m && m[1] ? m[1] : fallback;
}

function readStyleNumber(style: string, key: string, fallback: number): number {
  const m = style.match(new RegExp(`${key}=([\\d.]+)`));
  if (!m) return fallback;
  const value = Number(m[1]);
  return Number.isFinite(value) ? value : fallback;
}

function decodeXml(input: string): string {
  return String(input || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}

function wrapLabel(label: string, maxChars: number): string[] {
  const lines: string[] = [];
  for (const raw of label.split('\n')) {
    const chars = [...raw];
    if (!chars.length) {
      lines.push('');
      continue;
    }
    for (let i = 0; i < chars.length; i += maxChars) {
      lines.push(chars.slice(i, i + maxChars).join(''));
    }
  }
  return lines.slice(0, 6);
}
