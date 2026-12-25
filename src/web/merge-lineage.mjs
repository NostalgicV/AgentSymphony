import * as React from 'react';
import { buildMergeLineage, LINEAGE_NODE_WIDTH as W, LINEAGE_NODE_HEIGHT as H } from '../core/merge-lineage.mjs';
import { useGraphCamera } from './graph-camera.mjs';
import { shortSessionId } from '../shared/session-id.mjs';

const h = React.createElement;

export class MergeLineageBoundary extends React.Component {
  state = { error: null, attempt: 0 };
  static getDerivedStateFromError(error) { return { error }; }
  render() {
    const { error, attempt } = this.state;
    if (!error) return h(React.Fragment, { key: attempt }, this.props.children);
    const { navigate, returnTo, S, title = '合并脉络', onExit } = this.props;
    return h('div', { className: 'st-view', 'data-lineage-error': '1' },
      h('div', { className: 'st-topbar' }, h('h2', { className: 'st-topbar-title' }, title)),
      h('div', { role: 'alert', style: S.bad }, `${title}暂时无法显示。`, h('div', null, String(error.message || error))),
      h('div', { style: { display: 'flex', gap: 8, padding: '0 24px' } },
        h('button', { className: 'wb-btn wb-btn-sm', onClick: () => this.setState({ error: null, attempt: attempt + 1 }) }, '重试画布'),
        h('button', { className: 'wb-btn wb-btn-sm', onClick: () => onExit ? onExit() : navigate(returnTo || { kind: 'canvas' }) }, '返回上一页')));
  }
}

export function MergeLineageButton({ id, count, navigate, returnTo, onFocus }) {
  return h('button', {
    className: 'wb-chip wb-chip-accent',
    style: { border: 0, cursor: 'pointer', flexShrink: 0 },
    title: '查看完整合并脉络',
    'aria-label': '查看合并脉络',
    'data-merge-lineage-trigger': id,
    onClick: event => {
      event.stopPropagation();
      if (onFocus) onFocus(id);
      else navigate({ kind: 'canvas', focusId: id, returnTo });
    },
  },
  h('svg', { width: 13, height: 13, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, 'aria-hidden': true },
    h('path', { d: 'M3 4h3c4 0 3 6 7 6h4M3 16h3c4 0 3-6 7-6m1-3 3 3-3 3' })),
  `合并${count ? ` ${count}` : ''}`);
}

export function MergeLineageView({ data, id, navigate, returnTo, S }) {
  const graph = React.useMemo(() => buildMergeLineage(data, id), [data, id]);
  const { wrap, camera, fit, zoom, handlers } = useGraphCamera({ ...graph, layoutKey: id });
  const markerId = React.useId().replaceAll(':', '_');
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const back = returnTo || { kind: 'canvas' };
  const root = byId.get(id);

  return h('div', { className: 'st-view', 'data-merge-lineage-view': id },
    h('div', { className: 'st-topbar' },
      h('button', { className: 'wb-btn wb-btn-sm', onClick: () => navigate(back) }, '← 返回'),
      h('h2', { className: 'st-topbar-title' }, '合并脉络'),
      h('span', { className: 'st-topbar-sub', style: { overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 320, whiteSpace: 'nowrap' }, title: root.title }, root.title),
      h('span', { className: 'st-spacer' }),
      h('span', { className: 'wb-mono' }, `${graph.nodes.length} 会话 · ${graph.edges.length} 合并 · ${graph.levels} 层`)),
    graph.warnings.length
      ? h('div', { role: 'status', style: { ...S.warn, maxHeight: 90, overflow: 'auto' } }, graph.warnings.map(warning => h('div', { key: warning }, warning)))
      : null,
    h('div', {
      ref: wrap,
      ...handlers,
      className: 'st-graph-stage',
      style: { touchAction: 'none' },
      tabIndex: 0,
      role: 'region',
      'aria-label': '会话合并关系画布',
    },
    h('div', { className: 'st-graph-hud-bl' }, '从左到右：来源会话 → 合并结果（拖拽平移，Ctrl + 滚轮缩放）'),
    h('div', { className: 'st-graph-hud-br' },
      h('button', { className: 'wb-icon-btn', 'aria-label': '缩小合并画布', onClick: () => zoom(1 / 1.2) }, '−'),
      h('span', { className: 'wb-mono', style: { minWidth: 42, textAlign: 'center', color: 'var(--st-ink-1)' }, 'data-lineage-zoom': '1' }, `${Math.round(camera.scale * 100)}%`),
      h('button', { className: 'wb-icon-btn', 'aria-label': '放大合并画布', onClick: () => zoom(1.2) }, '+'),
      h('span', { style: { width: 1, height: 16, background: 'var(--st-border)', margin: '0 2px' } }),
      h('button', { className: 'wb-ghost-btn', style: { padding: '4px 9px', fontSize: 12 }, onClick: fit }, '适应画布')),
    h('div', {
      'data-lineage-plane': '1',
      style: {
        position: 'absolute',
        width: graph.width,
        height: graph.height,
        transformOrigin: '0 0',
        transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})`,
      },
    },
    h('svg', {
      width: graph.width,
      height: graph.height,
      style: { position: 'absolute', inset: 0, overflow: 'visible' },
      role: 'img',
      'aria-label': '箭头从来源指向合并结果',
    },
    h('defs', null,
      h('marker', { id: markerId, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' },
        h('path', { d: 'M0 0 10 5 0 10z', fill: 'context-stroke' }))),
    graph.edges.map(edge => {
      const source = byId.get(edge.source);
      const target = byId.get(edge.target);
      const x1 = source.x + W;
      const y1 = source.y + H / 2;
      const x2 = target.x - 3;
      const y2 = target.y + H / 2;
      const bend = Math.max(52, Math.abs(x2 - x1) / 2);
      const sx = source.x + W * 0.4;
      const tx = target.x + W * 0.6;
      const lane = edge.routeY;
      const path = lane === undefined
        ? `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`
        : `M${sx},${source.y} V${lane + 12} Q${sx},${lane} ${sx + 12},${lane} H${tx - 12} Q${tx},${lane} ${tx},${lane + 12} V${target.y - 3}`;
      return h('path', {
        key: JSON.stringify([edge.source, edge.target]),
        'data-lineage-edge': '1',
        'data-source': edge.source,
        'data-target': edge.target,
        d: path,
        fill: 'none',
        stroke: edge.cycle ? 'var(--st-bad)' : 'var(--st-accent)',
        strokeOpacity: 0.72,
        strokeWidth: 2.2,
        strokeDasharray: edge.cycle ? '6 5' : undefined,
        markerEnd: `url(#${markerId})`,
      }, h('title', null, `${source.title} → ${target.title}${edge.throughTurnId ? `\n来源截止轮次：${edge.throughTurnId}` : ''}`));
    })),
    graph.nodes.map(node => h('article', {
      key: node.id,
      className: 'epoch-lineage-node',
      'data-lineage-node': node.id,
      'data-current': node.current ? 'true' : undefined,
      style: { left: node.x, top: node.y, width: W, height: H },
    },
    h('div', { className: 'epoch-lineage-kind' },
      h('span', null, `${(node.provider || 'agy').toUpperCase()} · ${node.current ? '当前会话' : node.merged ? '中间合并' : node.unavailable || node.incomplete ? '来源待核实' : '起始来源'}`),
      node.unavailable ? h('span', null, '历史引用') : null),
    h('strong', { className: 'epoch-lineage-title', title: node.title }, node.title),
    h('div', { className: 'epoch-lineage-id', title: node.id }, shortSessionId(node.id)),
    h('div', { className: 'epoch-lineage-node-foot' },
      h('span', null, node.sources.length ? `${node.sources.length} 个来源` : node.incomplete ? '来源缺失' : node.unavailable ? '保留已知关系' : '起始来源'),
      h('button', { className: 'wb-link-btn', onClick: () => navigate({ kind: 'conversation', id: node.id, backTo: { kind: 'merge-lineage', id, returnTo } }) }, '查看对话 →')))),
    )),
  );
}
