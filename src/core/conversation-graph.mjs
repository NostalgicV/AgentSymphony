import { mergeLineageIndex } from './merge-lineage.mjs';
import { labelUnion } from './merge-labels.mjs';
import { providerOf } from '../shared/session-id.mjs';
import { computeContextMetrics } from '../shared/token-usage.mjs';
import { listWorkspaces, workspaceIdentity, workspaceOf } from './workspaces.mjs';
import { getCategories, resolveCategory, UNCATEGORIZED_ID, cleanTags } from '../shared/board-shared.mjs';

export const GRAPH_NODE_WIDTH = 280, GRAPH_NODE_HEIGHT = 196;
export const SWIM_CARD_WIDTH = 256, SWIM_CARD_HEIGHT = 172;
export const SWIM_COL_GAP = 136, SWIM_ROW_GAP = 26;
export const SWIM_SAT_WIDTH = 256, SWIM_SAT_HEIGHT = 82;
export const SWIM_SAT_GROUP_HEIGHT = 68, SWIM_SAT_CHILD_HEIGHT = 66, SWIM_SAT_CHILD_INDENT = 18;
export const SWIM_SAT_GAP = 10, SWIM_SAT_INDENT = 28, SWIM_SAT_TOP_GAP = 28;
const W = GRAPH_NODE_WIDTH, H = GRAPH_NODE_HEIGHT;

export function specialistGroupInfo(hubId, node) {
  const titleStr = String(node?.title || '').trim();
  const titleMatch = /^\[专精\]\s*([^·|—]+?)(?:\s*[·|—]|$)/.exec(titleStr);
  const parsedName = titleMatch ? titleMatch[1].trim() : '';
  const label = node?.delegationMeta?.agentName || parsedName || titleStr || '专精';
  const groupKey = `${hubId}::${node?.delegationMeta?.agentId || parsedName || label}`;
  return { groupKey, label };
}

export function formatTurnLabel(turnId) {
  if (typeof turnId !== 'string' || !turnId.trim()) return '';
  const clean = turnId.trim();
  const tailNum = /(?:turn|step)-(?:\d{10,}-)?(\d+)$/i.exec(clean);
  if (tailNum) {
    const n = Number(tailNum[1]);
    if (Number.isFinite(n) && n >= 0) return `第 ${n === 0 ? 1 : n} 轮`;
  }
  const plainNum = /^(\d+)$/.exec(clean);
  if (plainNum) return `第 ${plainNum[1]} 轮`;
  return clean.length > 14 ? `${clean.slice(0, 12)}…` : clean;
}

export function edgeSemanticLabel(edge) {
  if (edge.cycle) return '循环引用';
  if (edge.kind === 'delegation') {
    const base = edge.agentName ? `委派 · ${edge.agentName}` : '专精委派';
    return edge.runCount > 1 ? `${base} ×${edge.runCount}` : base;
  }
  const turnText = formatTurnLabel(edge.throughTurnId);
  if (edge.kind === 'merge') {
    if (edge.messageCount) return `合并 · ${edge.messageCount}条`;
    if (turnText) return `合并 · ${turnText}`;
    return '合并汇聚';
  }
  const prefix = edge.mode === 'soft' ? '快照分叉' : '原生分叉';
  return turnText ? `${prefix} · ${turnText}` : prefix;
}

export function edgeShortLabel(edge) {
  if (edge.cycle) return '循环';
  if (edge.kind === 'delegation') {
    return edge.runCount > 1 ? `委×${edge.runCount}` : '委派';
  }
  const turnNum = /(?:turn|step)-(?:\d{10,}-)?(\d+)$/i.exec(String(edge.throughTurnId || ''));
  const rTag = turnNum ? `R${Math.max(1, Number(turnNum[1]) || 1)}` : '';
  if (edge.kind === 'merge') {
    if (edge.messageCount) return `合·${edge.messageCount}`;
    return rTag ? `合·${rTag}` : '合并';
  }
  const prefix = edge.mode === 'soft' ? '快' : '分';
  return rTag ? `${prefix}·${rTag}` : prefix;
}

export function edgeSemanticDetail(edge) {
  if (edge.cycle) return '检测到循环来源关系，已自动停止递归展开。';
  if (edge.kind === 'delegation') {
    const cap = edge.capability === 'write' ? '编码执行' : '只读调研';
    const countText = edge.runCount > 1 ? ` · 共委派 ${edge.runCount} 次（复用会话）` : '';
    return `由中枢模型委派给「${edge.agentName || '专精模型'}」（${edge.engine || 'agent'} · ${cap}）执行${countText}`;
  }
  if (edge.kind === 'merge') {
    const parts = [];
    if (edge.messageCount) parts.push(`带入 ${edge.messageCount} 条消息`);
    if (edge.pageCount) parts.push(`${edge.pageCount} 页快照`);
    if (edge.throughTurnId) parts.push(`截止 ${formatTurnLabel(edge.throughTurnId)}`);
    return parts.length ? parts.join(' · ') : '作为上下文来源汇入本合并会话';
  }
  if (edge.mode === 'soft') {
    return edge.throughTurnId
      ? `从历史 ${formatTurnLabel(edge.throughTurnId)} 快照分叉，隔离探索分支方向`
      : '以单来源快照软分叉，隔离探索新方向';
  }
  return edge.throughTurnId
    ? `在 ${formatTurnLabel(edge.throughTurnId)} 处原生 ACP 分叉，完整继承上下文`
    : '原生 ACP 分叉，完整继承上下文继续推进';
}

export function graphBounds(nodes) {
  if (!nodes.length) return { x: 0, y: 0, width: 400, height: 240 };
  const x = Math.min(...nodes.map(node => node.x)) - 24, y = Math.min(...nodes.map(node => node.y)) - 40;
  return { x, y, width: Math.max(...nodes.map(node => node.x + W)) - x + 24, height: Math.max(...nodes.map(node => node.y + H)) - y + 24 };
}

function layoutDag(nodes, edges, {
  cardW = W,
  cardH = H,
  colGap = 100,
  rowGap = 32,
  stackVertically = false,
  padX = 24,
  padY = 16,
  layoutMode = 'dag', // 'dag' (left-to-right) | 'tree' (top-to-bottom)
  compactBranches = false,
  satelliteRail = false,
  satW = SWIM_SAT_WIDTH,
  satH = SWIM_SAT_HEIGHT,
  satGroupH = SWIM_SAT_GROUP_HEIGHT,
  satChildH = SWIM_SAT_CHILD_HEIGHT,
  satChildIndent = SWIM_SAT_CHILD_INDENT,
  satGap = SWIM_SAT_GAP,
  satIndent = SWIM_SAT_INDENT,
  satTopGap = SWIM_SAT_TOP_GAP,
} = {}) {
  if (!nodes.length) return { width: 400, height: 200 };
  const isTree = layoutMode === 'tree';
  const byId = new Map(nodes.map(node => [node.id, node]));

  // Reset layout flags
  for (const node of nodes) {
    node.rank = 0;
    node.isSatellite = false;
    node.isSatelliteGroupChild = false;
    node.satelliteHubId = null;
    node.satelliteGroupId = null;
    node.cardW = cardW;
    node.cardH = node.isSatelliteGroup ? satGroupH : cardH;
    node.satBlockH = 0;
    node.satelliteIds = [];
    delete node.compactLane;
  }
  for (const edge of edges) {
    edge.cycle = false;
    edge.isSatelliteEdge = false;
    edge.isGroupChildEdge = false;
    delete edge.routeY;
    delete edge.routeX;
    delete edge.pillX;
    delete edge.pillY;
    delete edge.compactRoute;
  }

  // Separate pure delegation satellites (and optional group headers + children) from primary DAG nodes
  const satByHub = new Map();
  const childrenByGroup = new Map();
  const primaryNodeSet = new Set(nodes.map(n => n.id));
  if (satelliteRail) {
    const incomingPrimary = new Map();
    const outgoingPrimary = new Map();
    const incomingDel = new Map();
    const outgoingDel = new Map();
    for (const edge of edges) {
      if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
      if (edge.kind === 'delegation') {
        if (!incomingDel.has(edge.target)) incomingDel.set(edge.target, []);
        incomingDel.get(edge.target).push(edge);
        if (!outgoingDel.has(edge.source)) outgoingDel.set(edge.source, []);
        outgoingDel.get(edge.source).push(edge);
      } else {
        if (!incomingPrimary.has(edge.target)) incomingPrimary.set(edge.target, []);
        incomingPrimary.get(edge.target).push(edge);
        if (!outgoingPrimary.has(edge.source)) outgoingPrimary.set(edge.source, []);
        outgoingPrimary.get(edge.source).push(edge);
      }
    }
    // First attach children of expanded group header nodes
    for (const node of nodes) {
      if (node.isSatelliteGroup) continue;
      const delIn = incomingDel.get(node.id) || [];
      const priIn = incomingPrimary.get(node.id) || [];
      const priOut = outgoingPrimary.get(node.id) || [];
      const delOut = outgoingDel.get(node.id) || [];
      if (
        delIn.length === 1
        && priIn.length === 0
        && priOut.length === 0
        && delOut.length === 0
        && !node.merged
      ) {
        const parentEdge = delIn[0];
        const parentNode = byId.get(parentEdge.source);
        if (parentNode?.isSatelliteGroup) {
          node.isSatellite = true;
          node.isSatelliteGroupChild = true;
          node.satelliteHubId = parentNode.hubId || parentEdge.source;
          node.satelliteGroupId = parentNode.id;
          node.cardW = satW - 6;
          node.cardH = satChildH;
          parentEdge.isSatelliteEdge = true;
          parentEdge.isGroupChildEdge = true;
          primaryNodeSet.delete(node.id);
          if (!childrenByGroup.has(parentNode.id)) childrenByGroup.set(parentNode.id, []);
          childrenByGroup.get(parentNode.id).push(node);
        }
      }
    }
    // Next attach top-level pure leaf satellites and group headers to their hub
    for (const node of nodes) {
      if (node.isSatelliteGroupChild) continue;
      const delIn = incomingDel.get(node.id) || [];
      const priIn = incomingPrimary.get(node.id) || [];
      const priOut = outgoingPrimary.get(node.id) || [];
      const delOut = outgoingDel.get(node.id) || [];
      const isGroupNode = Boolean(node.isSatelliteGroup);
      if (
        delIn.length === 1
        && priIn.length === 0
        && priOut.length === 0
        && (isGroupNode || delOut.length === 0)
        && !node.merged
      ) {
        const hubEdge = delIn[0];
        const hubId = hubEdge.source;
        if (hubId !== node.id && byId.has(hubId)) {
          node.isSatellite = true;
          node.satelliteHubId = hubId;
          node.cardW = satW;
          node.cardH = isGroupNode ? satGroupH : satH;
          hubEdge.isSatelliteEdge = true;
          primaryNodeSet.delete(node.id);
          if (!satByHub.has(hubId)) satByHub.set(hubId, []);
          satByHub.get(hubId).push(node);
        }
      }
    }
    // Sort group children by recency, and top-level satellites: write (coding) first, then readonly, then recency
    for (const kids of childrenByGroup.values()) {
      kids.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0) || a.id.localeCompare(b.id));
    }
    for (const [hubId, sats] of satByHub.entries()) {
      sats.sort((a, b) => {
        const aCap = a.isSatelliteGroup ? a.capability : a.delegationMeta?.capability;
        const bCap = b.isSatelliteGroup ? b.capability : b.delegationMeta?.capability;
        const aWrite = aCap === 'write' ? 0 : 1;
        const bWrite = bCap === 'write' ? 0 : 1;
        if (aWrite !== bWrite) return aWrite - bWrite;
        return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0) || a.id.localeCompare(b.id);
      });
      const hub = byId.get(hubId);
      if (hub) {
        const flatIds = [];
        let blockH = satTopGap;
        sats.forEach((sat, idx) => {
          flatIds.push(sat.id);
          if (idx > 0) blockH += satGap;
          blockH += sat.cardH;
          const kids = childrenByGroup.get(sat.id) || [];
          if (kids.length > 0) {
            kids.forEach(kid => {
              flatIds.push(kid.id);
              blockH += 8 + kid.cardH;
            });
          }
        });
        hub.satelliteIds = flatIds;
        hub.satBlockH = sats.length > 0 ? blockH : 0;
      }
    }
  }

  const primaryNodes = nodes.filter(n => primaryNodeSet.has(n.id));
  const primaryEdges = edges.filter(e => !e.isSatelliteEdge && primaryNodeSet.has(e.source) && primaryNodeSet.has(e.target));

  const neighbors = new Map(primaryNodes.map(node => [node.id, []]));
  const parents = new Map(primaryNodes.map(node => [node.id, []]));
  for (const edge of primaryEdges) {
    neighbors.get(edge.source).push(edge.target);
    neighbors.get(edge.target).push(edge.source);
    parents.get(edge.target).push(edge);
  }
  const colors = new Map();
  for (const node of primaryNodes) {
    if (colors.has(node.id)) continue;
    colors.set(node.id, 1);
    const stack = [{ id: node.id, index: 0 }];
    while (stack.length) {
      const frame = stack.at(-1), previous = parents.get(frame.id);
      if (frame.index === previous.length) { colors.set(frame.id, 2); stack.pop(); continue; }
      const edge = previous[frame.index++];
      if (colors.get(edge.source) === 1) edge.cycle = true;
      else if (!colors.has(edge.source)) { colors.set(edge.source, 1); stack.push({ id: edge.source, index: 0 }); }
    }
  }
  const indegree = new Map(primaryNodes.map(node => [node.id, 0])), outgoing = new Map(primaryNodes.map(node => [node.id, []]));
  for (const edge of primaryEdges) {
    if (!edge.cycle) {
      indegree.set(edge.target, indegree.get(edge.target) + 1);
      outgoing.get(edge.source).push(edge.target);
    }
  }
  const queue = primaryNodes.filter(node => indegree.get(node.id) === 0).map(node => node.id);
  for (let index = 0; index < queue.length; index++) {
    const source = byId.get(queue[index]);
    for (const targetId of outgoing.get(source.id)) {
      const target = byId.get(targetId);
      target.rank = Math.max(target.rank, source.rank + 1);
      indegree.set(targetId, indegree.get(targetId) - 1);
      if (indegree.get(targetId) === 0) queue.push(targetId);
    }
  }
  const visited = new Set(), groups = [];
  for (const node of primaryNodes) {
    if (visited.has(node.id)) continue;
    const ids = [node.id]; visited.add(node.id);
    for (let index = 0; index < ids.length; index++) {
      for (const neighbor of neighbors.get(ids[index])) {
        if (!visited.has(neighbor)) { visited.add(neighbor); ids.push(neighbor); }
      }
    }
    const members = ids.map(id => byId.get(id));
    const memberIds = new Set(ids);
    const satMembers = [];
    for (const m of members) {
      const sats = satByHub.get(m.id);
      if (sats) {
        for (const s of sats) {
          satMembers.push(s);
          memberIds.add(s.id);
          const kids = childrenByGroup.get(s.id);
          if (kids) {
            for (const kid of kids) {
              satMembers.push(kid);
              memberIds.add(kid.id);
            }
          }
        }
      }
    }
    const allGroupMembers = [...members, ...satMembers];
    const relations = edges.filter(edge => memberIds.has(edge.source) && memberIds.has(edge.target));
    const levels = Math.max(...members.map(member => member.rank)) + 1;
    const columns = Array.from({ length: levels }, () => []);
    for (const member of members) columns[member.rank].push(member);
    let lanes = 0;
    for (const edge of relations) {
      if (!edge.isSatelliteEdge && (edge.cycle || byId.get(edge.target).rank - byId.get(edge.source).rank > 1)) {
        if (isTree) edge.routeX = 18 + lanes++ * 26;
        else edge.routeY = 16 + lanes++ * 24;
      }
    }

    const outPrimaryCount = new Map();
    const inPrimaryCount = new Map();
    for (const e of relations) {
      if (e.isSatelliteEdge || e.cycle) continue;
      outPrimaryCount.set(e.source, (outPrimaryCount.get(e.source) || 0) + 1);
      inPrimaryCount.set(e.target, (inPrimaryCount.get(e.target) || 0) + 1);
    }

    let width = 0;
    let height = 0;
    const hasSatellites = satMembers.length > 0;

    if (isTree) {
      // Top-down hierarchical tree layout: rank flows along Y, siblings spread along X
      const leftLanePad = lanes > 0 ? 36 + lanes * 26 : 24;
      const levelGapY = 96;
      const colGapX = 44;
      const compactTreeRowGap = 44;
      const rowMeta = columns.map(column => {
        column.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id));
        const useTwoRows = compactBranches && column.length >= 6 && column.every(m => (outPrimaryCount.get(m.id) || 0) === 0 && !(m.satBlockH > 0));
        if (useTwoRows) {
          const perRow = Math.ceil(column.length / 2);
          return {
            useTwoRows: true,
            perRow,
            rowW: perRow * cardW + (perRow - 1) * colGapX,
            rowH: cardH * 2 + compactTreeRowGap,
          };
        }
        const totalW = column.length * cardW + Math.max(0, column.length - 1) * colGapX;
        const maxH = Math.max(...column.map(m => cardH + (m.satBlockH || 0)), cardH);
        return { useTwoRows: false, perRow: column.length, rowW: totalW, rowH: maxH };
      });
      const maxRowW = Math.max(...rowMeta.map(r => r.rowW), cardW);
      let curY = 20;
      let maxRight = leftLanePad + maxRowW;
      for (let rank = 0; rank < columns.length; rank++) {
        const column = columns[rank];
        const meta = rowMeta[rank];
        const startX = leftLanePad + (maxRowW - meta.rowW) / 2;
        column.forEach((member, idx) => {
          const subRow = meta.useTwoRows ? Math.floor(idx / meta.perRow) : 0;
          const subCol = meta.useTwoRows ? (idx % meta.perRow) : idx;
          member.x = startX + subCol * (cardW + colGapX);
          member.y = curY + subRow * (cardH + compactTreeRowGap);
          if (subRow === 1) {
            member.compactLane = {
              kind: 'tree-row2',
              gutterX: subCol === 0 ? member.x - 20 : member.x - colGapX / 2,
              topGutterY: curY - 22,
              midRowY: member.y - compactTreeRowGap / 2,
            };
          }
          maxRight = Math.max(maxRight, member.x + cardW);
          const sats = satByHub.get(member.id);
          if (sats && sats.length > 0) {
            let sy = member.y + cardH + satTopGap;
            sats.forEach((sat, sIdx) => {
              if (sIdx > 0) sy += satGap;
              sat.x = member.x + satIndent;
              sat.y = sy;
              maxRight = Math.max(maxRight, sat.x + sat.cardW);
              sy += sat.cardH;
              const kids = childrenByGroup.get(sat.id);
              if (kids && kids.length > 0) {
                for (const kid of kids) {
                  sy += 8;
                  kid.x = sat.x + satChildIndent;
                  kid.y = sy;
                  maxRight = Math.max(maxRight, kid.x + kid.cardW);
                  sy += kid.cardH;
                }
              }
            });
          }
        });
        curY += meta.rowH + levelGapY;
      }
      width = maxRight + 12;
      height = curY - levelGapY + 20;
    } else {
      // Standard left-to-right DAG layout with optional compact 2-col packing for >= 4 leaf siblings
      const subColGap = 48;
      const compactRowGap = 40;
      const colMeta = columns.map(column => {
        column.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id));
        const allPureLeaves = column.length >= 4
          && column.every(m => (outPrimaryCount.get(m.id) || 0) === 0 && (inPrimaryCount.get(m.id) || 0) <= 1 && !(m.satBlockH > 0));
        if (compactBranches && allPureLeaves) {
          const leftCol = column.filter((_, i) => i % 2 === 0);
          const rightCol = column.filter((_, i) => i % 2 === 1);
          const colH = Math.max(
            leftCol.length * cardH + Math.max(0, leftCol.length - 1) * compactRowGap,
            rightCol.length * cardH + Math.max(0, rightCol.length - 1) * compactRowGap,
          );
          return { compact2Col: true, colW: cardW * 2 + subColGap, colH };
        }
        let total = 0;
        column.forEach((m, idx) => {
          total += cardH + (m.satBlockH || 0);
          if (idx > 0) total += rowGap;
        });
        return { compact2Col: false, colW: cardW, colH: total };
      });
      const anyCompact2Col = colMeta.some(c => c.compact2Col);
      const top = Math.max(lanes > 0 ? 34 + lanes * 24 : 12, anyCompact2Col ? 36 : 12);
      const maxColH = Math.max(...colMeta.map(c => c.colH), cardH);
      height = top + maxColH + 16;
      let curX = 0;
      let maxRight = 0;
      for (let rank = 0; rank < columns.length; rank++) {
        const column = columns[rank];
        const meta = colMeta[rank];
        if (meta.compact2Col) {
          const startY = hasSatellites ? top : top + (maxColH - meta.colH) / 2;
          column.forEach((member, idx) => {
            const sc = idx % 2;
            const sr = Math.floor(idx / 2);
            member.x = curX + sc * (cardW + subColGap);
            member.y = startY + sr * (cardH + compactRowGap);
            if (sc === 1) {
              member.compactLane = {
                kind: 'dag-col2',
                trunkX: curX - 20,
                gutterY: sr === 0 ? member.y - 20 : member.y - compactRowGap / 2,
                midColX: curX + cardW + subColGap / 2,
                pillX: curX + cardW * 0.5,
              };
            }
            maxRight = Math.max(maxRight, member.x + cardW);
          });
        } else {
          let curY = hasSatellites ? top : top + (maxColH - meta.colH) / 2;
          column.forEach(member => {
            member.x = curX;
            member.y = curY;
            maxRight = Math.max(maxRight, member.x + cardW);
            const sats = satByHub.get(member.id);
            if (sats && sats.length > 0) {
              let sy = member.y + cardH + satTopGap;
              sats.forEach((sat, idx) => {
                if (idx > 0) sy += satGap;
                sat.x = member.x + satIndent;
                sat.y = sy;
                maxRight = Math.max(maxRight, sat.x + sat.cardW);
                sy += sat.cardH;
                const kids = childrenByGroup.get(sat.id);
                if (kids && kids.length > 0) {
                  for (const kid of kids) {
                    sy += 8;
                    kid.x = sat.x + satChildIndent;
                    kid.y = sy;
                    maxRight = Math.max(maxRight, kid.x + kid.cardW);
                    sy += kid.cardH;
                  }
                }
              });
            }
            curY += cardH + (member.satBlockH || 0) + rowGap;
          });
        }
        curX += meta.colW + colGap;
      }
      width = Math.max(maxRight, cardW);
    }

    // Compute default pill coordinates + gutter routing for compact 2-col/2-row edges + de-overlap pass
    const pillItems = [];
    for (const edge of relations) {
      if (edge.isSatelliteEdge) continue;
      const src = byId.get(edge.source);
      const dst = byId.get(edge.target);
      if (!src || !dst) continue;
      if (isTree) {
        if (edge.routeX !== undefined) {
          edge.pillX = edge.routeX;
          edge.pillY = (src.y + cardH / 2 + dst.y + (dst.cardH || cardH) / 2) / 2;
        } else if (dst.compactLane?.kind === 'tree-row2') {
          edge.compactRoute = { ...dst.compactLane };
          edge.pillX = dst.x + (dst.cardW || cardW) / 2;
          edge.pillY = dst.compactLane.midRowY;
        } else {
          edge.pillX = (src.x + cardW / 2 + dst.x + (dst.cardW || cardW) / 2) / 2;
          edge.pillY = (src.y + cardH + dst.y - 4) / 2;
        }
      } else if (edge.routeY !== undefined) {
        edge.pillX = (src.x + cardW * 0.42 + dst.x + (dst.cardW || cardW) * 0.58) / 2;
        edge.pillY = edge.routeY;
      } else if (dst.compactLane?.kind === 'dag-col2') {
        edge.compactRoute = { ...dst.compactLane };
        edge.pillX = dst.compactLane.pillX;
        edge.pillY = dst.compactLane.gutterY;
      } else {
        const x1 = src.x + cardW;
        const y1 = src.y + cardH / 2;
        const x2 = dst.x - 4;
        const y2 = dst.y + (dst.cardH || cardH) / 2;
        // Center horizontally in the open gap between columns so pills never clip into card borders
        const t = edge.kind === 'merge' ? 0.54 : 0.48;
        edge.pillX = x1 + (x2 - x1) * t;
        edge.pillY = y1 + (y2 - y1) * t;
      }
      pillItems.push(edge);
    }
    pillItems.sort((a, b) => a.pillY - b.pillY || a.pillX - b.pillX);
    for (let i = 0; i < pillItems.length; i++) {
      for (let j = 0; j < i; j++) {
        const cur = pillItems[i];
        const prev = pillItems[j];
        // Never displace pills already cleanly seated in a dedicated compact corridor
        if (cur.compactRoute) continue;
        const minDx = 96;
        const minDy = 24;
        if (Math.abs(cur.pillX - prev.pillX) < minDx && Math.abs(cur.pillY - prev.pillY) < minDy) {
          cur.pillY = prev.pillY + minDy;
        }
      }
    }

    const latestUpdated = Math.max(...allGroupMembers.map(m => m.updatedAt || m.createdAt || 0));
    groups.push({
      members: allGroupMembers,
      relations,
      latestUpdated,
      width,
      height,
    });
  }

  const shiftCompactRoute = (route, dx, dy) => {
    if (!route) return;
    if (route.kind === 'dag-col2') {
      route.trunkX += dx;
      route.midColX += dx;
      route.pillX += dx;
      route.gutterY += dy;
    } else if (route.kind === 'tree-row2') {
      route.gutterX += dx;
      route.topGutterY += dy;
      route.midRowY += dy;
    }
  };

  if (stackVertically) {
    groups.sort((a, b) => b.latestUpdated - a.latestUpdated);
    let y = padY;
    let maxW = 0;
    for (const group of groups) {
      for (const node of group.members) { node.x += padX; node.y += y; }
      for (const edge of group.relations) {
        if (edge.routeY !== undefined) edge.routeY += y;
        if (edge.routeX !== undefined) edge.routeX += padX;
        if (edge.pillX !== undefined) edge.pillX += padX;
        if (edge.pillY !== undefined) edge.pillY += y;
        shiftCompactRoute(edge.compactRoute, padX, y);
      }
      maxW = Math.max(maxW, padX * 2 + group.width);
      y += group.height + 24;
    }
    return { width: Math.max(cardW + padX * 2, maxW), height: Math.max(cardH + padY * 2, y - 24 + padY) };
  }

  const shelfWidth = Math.max(1280, ...groups.map(group => group.width));
  let x = padX, y = padY, rowHeight = 0, width = 0;
  for (const group of groups) {
    if (x > padX && x + group.width > shelfWidth + padX) { x = padX; y += rowHeight + 32; rowHeight = 0; }
    for (const node of group.members) { node.x += x; node.y += y; }
    for (const edge of group.relations) {
      if (edge.routeY !== undefined) edge.routeY += y;
      if (edge.routeX !== undefined) edge.routeX += x;
      if (edge.pillX !== undefined) edge.pillX += x;
      if (edge.pillY !== undefined) edge.pillY += y;
      shiftCompactRoute(edge.compactRoute, x, y);
    }
    rowHeight = Math.max(rowHeight, group.height); width = Math.max(width, x + group.width + padX); x += group.width + 40;
  }
  return { width: Math.max(400, width), height: Math.max(240, y + rowHeight + padY) };
}

function createGraphModel(data) {
  const lookup = mergeLineageIndex(data);
  const cache = new Map();
  const tasksMap = data.store?.tasks || {};

  const relationsOf = id => {
    if (cache.has(id)) return cache.get(id);
    const record = lookup(id);
    const result = record.sources.map(source => ({
      ...source,
      kind: 'merge',
      mode: null,
      pointKind: null,
    }));
    const fork = record.binding?.forkFrom;
    const parentId = fork?.sessionId || record.session?.nativeForkFrom;
    if (typeof parentId === 'string' && parentId) {
      result.push({
        sessionId: parentId,
        kind: 'fork',
        mode: fork?.mode || 'native',
        pointKind: fork?.point?.kind || 'latest',
        throughTurnId: fork?.point?.turnId || null,
      });
    }
    const delGroups = new Map();
    for (const del of Object.values(data.store?.delegations || {})) {
      if (!del || del.childSessionId !== id || !del.parentSessionId) continue;
      const pId = del.parentSessionId;
      const prev = delGroups.get(pId);
      const ts = Date.parse(del.completedAt || del.startedAt || '') || 0;
      if (!prev) {
        delGroups.set(pId, {
          sessionId: pId,
          kind: 'delegation',
          agentId: del.agentId || '',
          agentName: del.agentName || '',
          engine: del.engine || '',
          capability: del.capability || 'readonly',
          runCount: 1,
          status: del.status || '',
          reusedSession: Boolean(del.reusedSession),
          latestAt: ts,
        });
      } else {
        prev.runCount += 1;
        if (del.capability === 'write') prev.capability = 'write';
        if (del.reusedSession) prev.reusedSession = true;
        if (ts >= prev.latestAt) {
          prev.latestAt = ts;
          prev.status = del.status || prev.status;
          if (del.agentId) prev.agentId = del.agentId;
          if (del.agentName) prev.agentName = del.agentName;
          if (del.engine) prev.engine = del.engine;
        }
      }
    }
    for (const grouped of delGroups.values()) {
      result.push(grouped);
    }
    const seen = new Set();
    const unique = result.filter(source => {
      const key = JSON.stringify([source.kind, source.sessionId]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    cache.set(id, unique);
    return unique;
  };

  const makeNode = (id, fallback) => {
    const record = lookup(id);
    const session = record.session;
    const binding = record.binding || null;
    const cwd = binding?.project || session?.cwd || fallback?.cwd || '';
    const ws = session ? workspaceOf(session, data) : cwd;
    const createdAt = Number(session?.createdAt) || (binding?.boundAt ? Date.parse(binding.boundAt) || 0 : 0);
    const updatedAt = Math.max(Number(session?.updatedAt) || 0, createdAt);
    const versions = Array.isArray(binding?.versions) ? binding.versions : [];
    const tasks = (binding?.tasks || []).map(tid => tasksMap[tid]).filter(Boolean);
    const pref = data.store?.sessionPrefs?.[id] || {};
    const wsCats = getCategories(data.store, ws);
    const wsCatIds = new Set(wsCats.map(c => c.id));
    const category = typeof pref.category === 'string' && wsCatIds.has(pref.category) ? pref.category : UNCATEGORIZED_ID;
    const categoryMeta = resolveCategory(wsCats, category);
    const mergedLabels = labelUnion(cleanTags([...(pref.tags || []), ...(binding?.labels ?? (!session ? fallback?.labels : []))]));
    const engine = session?.engine || session?.ref?.provider || binding?.ref?.provider || providerOf(id);
    let model = session?.model || '';
    const matchDels = Object.values(data.store?.delegations || {}).filter(d => d?.childSessionId === id);
    if (!model) {
      const withModel = matchDels.find(d => d.model);
      if (withModel?.model) model = withModel.model;
    }
    let delegationMeta = null;
    if (matchDels.length > 0) {
      const sorted = [...matchDels].sort((a, b) => (Date.parse(b.completedAt || b.startedAt || '') || 0) - (Date.parse(a.completedAt || a.startedAt || '') || 0));
      const latest = sorted[0];
      delegationMeta = {
        agentId: latest.agentId || '',
        agentName: latest.agentName || '',
        engine: latest.engine || engine,
        capability: matchDels.some(d => d.capability === 'write') ? 'write' : (latest.capability || 'readonly'),
        runCount: matchDels.length,
        reusedSession: matchDels.some(d => d.reusedSession),
        status: latest.status || '',
        brief: String(latest.brief || '').replace(/\s+/g, ' ').trim(),
        parentSessionId: latest.parentSessionId || binding?.delegatedFrom || '',
        executionCwd: latest.cwd || binding?.executionCwd || '',
      };
    }
    const contextWindow = session?.contextWindow || null;
    const contextMetrics = computeContextMetrics(contextWindow, { engine, model });
    return {
      id,
      provider: engine,
      engine,
      model,
      contextWindow,
      contextMetrics,
      delegationMeta,
      title: (session && !session.unavailable ? session.title : null) || binding?.title || fallback?.title || session?.title || id,
      session,
      binding,
      merge: record.merge || null,
      labels: mergedLabels,
      category,
      categoryMeta,
      cwd,
      workspace: ws,
      workspaceKey: workspaceIdentity(ws),
      versions,
      tasks,
      note: pref.summary || binding?.note || '',
      createdAt,
      updatedAt,
      merged: record.merged,
      incomplete: record.incomplete,
      sourceCount: record.sources.length,
      parentCount: relationsOf(id).length,
      childCount: 0,
      forkParentCount: 0,
      forkChildCount: 0,
      delegationParentCount: 0,
      delegationChildCount: 0,
      isHub: false,
      isSpecialist: false,
      role: 'standalone',
      hasLineage: false,
      unavailable: !session || !!session.unavailable,
      rank: 0,
    };
  };

  return { lookup, relationsOf, makeNode };
}

export function buildConversationGraph(data, { visibleIds = (data.sessions || []).map(session => session.id), focusId = null, expandedIds = [], focusDepth = null } = {}) {
  const { relationsOf, makeNode } = createGraphModel(data);
  const expanded = new Set(expandedIds), scope = new Set(visibleIds);
  const ancestry = root => {
    const depth = new Map([[root, 0]]), queue = [root];
    for (let index = 0; index < queue.length; index++) {
      for (const source of relationsOf(queue[index])) {
        if (!depth.has(source.sessionId)) { depth.set(source.sessionId, depth.get(queue[index]) + 1); queue.push(source.sessionId); }
      }
    }
    return depth;
  };
  const focus = focusId ? ancestry(focusId) : new Map();
  const hidden = new Set([...focus].filter(([, depth]) => focusDepth != null && depth > focusDepth).map(([id]) => id));
  const nodes = new Map(), edges = [], warnings = [];
  const ensure = (id, fallback) => {
    if (nodes.has(id)) return;
    const base = makeNode(id, fallback);
    const inFocus = focus.has(id);
    const node = {
      ...base,
      outside: !scope.has(id),
      reference: !scope.has(id) && !expanded.has(id) && !inFocus,
      focused: id === focusId,
      inFocus,
      collapsedCount: inFocus && focusDepth != null && focus.get(id) >= focusDepth ? [...ancestry(id).keys()].filter(sourceId => hidden.has(sourceId)).length : 0,
    };
    nodes.set(id, node);
    if (base.incomplete) warnings.push(`${node.title}：合并来源记录不完整。`);
  };
  for (const id of [...scope].sort()) if (!hidden.has(id)) ensure(id);
  if (focusId) ensure(focusId);
  for (const node of nodes.values()) {
    if (node.reference || node.collapsedCount) continue;
    for (const source of relationsOf(node.id)) {
      if (hidden.has(source.sessionId)) continue;
      ensure(source.sessionId, source);
      const edge = {
        source: source.sessionId,
        target: node.id,
        kind: source.kind,
        mode: source.mode || null,
        pointKind: source.pointKind || null,
        throughTurnId: source.throughTurnId || null,
        messageCount: source.messageCount || 0,
        pageCount: source.pageCount || 0,
        agentName: source.agentName || null,
        engine: source.engine || null,
        capability: source.capability || null,
        runCount: source.runCount || 1,
        reusedSession: Boolean(source.reusedSession),
        cycle: false,
      };
      edge.label = edgeSemanticLabel(edge);
      edge.detail = edgeSemanticDetail(edge);
      edges.push(edge);
    }
  }
  for (const edge of edges) {
    const src = nodes.get(edge.source);
    const dst = nodes.get(edge.target);
    if (src) {
      src.childCount++;
      if (edge.kind === 'delegation') src.delegationChildCount++;
      else src.forkChildCount++;
    }
    if (dst) {
      if (edge.kind === 'delegation') dst.delegationParentCount++;
      else dst.forkParentCount++;
    }
  }
  for (const node of nodes.values()) {
    node.isHub = node.delegationChildCount > 0;
    node.isSpecialist = node.delegationParentCount > 0 && !node.merged;
    node.hasLineage = node.parentCount > 0 || node.childCount > 0;
    node.role = node.merged
      ? 'merge'
      : node.delegationParentCount > 0 && node.forkParentCount === 0
        ? 'specialist'
        : node.forkParentCount > 0
          ? 'fork'
          : node.delegationChildCount > 0
            ? 'hub'
            : node.forkChildCount > 0
              ? 'root'
              : 'standalone';
  }
  const list = [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id));
  const dimensions = layoutDag(list, edges);
  if (edges.some(edge => edge.cycle)) warnings.push('检测到循环来源关系，已用红色虚线标记并停止循环展开。');
  if (data.partial) warnings.push('当前会话目录尚未完整加载；画布仅展示已加载会话及已记录的来源。');
  const focusNodes = list.filter(node => node.inFocus);
  const focusBounds = focusId ? graphBounds(focusNodes) : null;
  if (focusBounds) {
    const overhead = edges.filter(edge => focus.has(edge.source) && focus.has(edge.target) && edge.routeY !== undefined).map(edge => edge.routeY - 20);
    const y = Math.min(focusBounds.y, ...overhead);
    focusBounds.height += focusBounds.y - y; focusBounds.y = y;
  }
  return { nodes: list, edges, ...dimensions, focusId, focusIds: [...focus.keys()], hiddenCount: hidden.size, focusBounds, warnings: [...new Set(warnings)] };
}

/**
 * Unified Swimlane Lineage Graph projection:
 * - Preserves full upstream/downstream provenance across all sessions
 * - Groups visible sessions into collapsible Workspace swimlanes
 * - Inside each swimlane, lays out lineage families left-to-right as a DAG with semantic edge pills,
 *   and neatly packs standalone sessions into a compact grid tray sorted by recency.
 */
export function buildSwimlaneGraph(data, {
  visibleIds = (data.sessions || []).map(s => s.id),
  focusId = null,
  focusOnly = false,
  collapsedHubIds = [],
  collapsedForkIds = [],
  expandedDelGroups = [],
  layoutMode = 'dag',
  compactBranches = false,
} = {}) {
  const { relationsOf, makeNode } = createGraphModel(data);
  const collapsedSet = new Set(collapsedHubIds || []);
  const collapsedForkSet = new Set(collapsedForkIds || []);
  const expandedGroupSet = new Set(expandedDelGroups || []);
  const allNodes = new Map();
  const allEdges = [];
  const warnings = [];

  const ensureGlobal = (id, fallback) => {
    if (allNodes.has(id)) return allNodes.get(id);
    const node = makeNode(id, fallback);
    allNodes.set(id, node);
    if (node.incomplete) warnings.push(`${node.title}：合并来源记录不完整。`);
    return node;
  };

  for (const session of data.sessions || []) ensureGlobal(session.id);
  for (const id of visibleIds) ensureGlobal(id);
  if (focusId) ensureGlobal(focusId);

  const edgeKeys = new Set();
  for (const node of [...allNodes.values()]) {
    for (const source of relationsOf(node.id)) {
      ensureGlobal(source.sessionId, source);
      const key = `${source.kind}|${source.sessionId}|${node.id}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      const edge = {
        source: source.sessionId,
        target: node.id,
        kind: source.kind,
        mode: source.mode || null,
        pointKind: source.pointKind || null,
        throughTurnId: source.throughTurnId || null,
        messageCount: source.messageCount || 0,
        pageCount: source.pageCount || 0,
        agentName: source.agentName || null,
        engine: source.engine || null,
        capability: source.capability || null,
        runCount: source.runCount || 1,
        reusedSession: Boolean(source.reusedSession),
        cycle: false,
      };
      edge.label = edgeSemanticLabel(edge);
      edge.shortLabel = edgeShortLabel(edge);
      edge.detail = edgeSemanticDetail(edge);
      allEdges.push(edge);
    }
  }

  const upstreamById = new Map();
  const downstreamById = new Map();
  for (const edge of allEdges) {
    const src = allNodes.get(edge.source);
    const dst = allNodes.get(edge.target);
    if (src) {
      src.childCount++;
      if (edge.kind === 'delegation') src.delegationChildCount++;
      else src.forkChildCount++;
    }
    if (dst) {
      if (edge.kind === 'delegation') dst.delegationParentCount++;
      else dst.forkParentCount++;
    }
    if (!upstreamById.has(edge.target)) upstreamById.set(edge.target, []);
    upstreamById.get(edge.target).push(edge);
    if (!downstreamById.has(edge.source)) downstreamById.set(edge.source, []);
    downstreamById.get(edge.source).push(edge);
    edge.crossWorkspace = Boolean(src && dst && src.workspaceKey !== dst.workspaceKey);
  }
  for (const node of allNodes.values()) {
    node.parentCount = (upstreamById.get(node.id) || []).length;
    node.isHub = node.delegationChildCount > 0;
    node.isSpecialist = node.delegationParentCount > 0 && !node.merged;
    node.hasLineage = node.parentCount > 0 || node.childCount > 0;
    node.role = node.merged
      ? 'merge'
      : node.delegationParentCount > 0 && node.forkParentCount === 0
        ? 'specialist'
        : node.forkParentCount > 0
          ? 'fork'
          : node.delegationChildCount > 0
            ? 'hub'
            : node.forkChildCount > 0
              ? 'root'
              : 'standalone';
  }

  const lineageSetOf = rootId => {
    if (!rootId || !allNodes.has(rootId)) return null;
    const set = new Set([rootId]);
    const up = [rootId];
    while (up.length) {
      const cur = up.shift();
      for (const e of upstreamById.get(cur) || []) {
        if (!set.has(e.source)) { set.add(e.source); up.push(e.source); }
      }
    }
    const down = [rootId];
    while (down.length) {
      const cur = down.shift();
      for (const e of downstreamById.get(cur) || []) {
        if (!set.has(e.target)) { set.add(e.target); down.push(e.target); }
      }
    }
    return set;
  };

  let scopeSet = new Set(visibleIds);
  if (focusOnly && focusId) {
    const focusLin = lineageSetOf(focusId);
    if (focusLin) scopeSet = focusLin;
  }

  const knownWorkspaces = listWorkspaces(data);
  const wsMetaByKey = new Map(knownWorkspaces.map(w => [workspaceIdentity(w.path), w]));

  const buckets = new Map();
  for (const id of scopeSet) {
    const node = allNodes.get(id);
    if (!node) continue;
    const key = node.workspaceKey || '__unassigned__';
    if (!buckets.has(key)) {
      const meta = wsMetaByKey.get(key);
      const activeVersion = (meta?.versions || []).find(v => v.status !== 'done') || meta?.versions?.[0] || null;
      buckets.set(key, {
        key,
        path: meta?.path || node.workspace || '',
        name: meta?.name || (node.workspace ? node.workspace.split(/[\\/]/).filter(Boolean).at(-1) : '未指定工作区'),
        activeVersion: activeVersion ? activeVersion.id : null,
        versions: meta?.versions || [],
        nodes: [],
      });
    }
    buckets.get(key).nodes.push(node);
  }

  const swimlanes = [];
  for (const bucket of buckets.values()) {
    const laneIds = new Set(bucket.nodes.map(n => n.id));
    const dagNodeMap = new Map();
    const standaloneNodes = [];

    for (const node of bucket.nodes) {
      if (node.hasLineage || node.id === focusId) {
        dagNodeMap.set(node.id, { ...node, outside: false, reference: false });
      } else {
        standaloneNodes.push(node);
      }
    }

    // Pull in direct upstream/downstream cross-workspace or out-of-filter nodes as dashed reference stubs so DAG edges stay coherent
    const laneEdges = [];
    const laneEdgeKeys = new Set();
    for (const node of [...dagNodeMap.values()]) {
      for (const edge of upstreamById.get(node.id) || []) {
        const ek = `${edge.kind}|${edge.source}|${edge.target}`;
        if (laneEdgeKeys.has(ek)) continue;
        laneEdgeKeys.add(ek);
        if (!dagNodeMap.has(edge.source)) {
          const ext = allNodes.get(edge.source);
          if (ext) dagNodeMap.set(ext.id, { ...ext, outside: !laneIds.has(ext.id), reference: !scopeSet.has(ext.id) || !laneIds.has(ext.id) });
        }
        laneEdges.push({ ...edge });
      }
      for (const edge of downstreamById.get(node.id) || []) {
        if (!laneIds.has(edge.target)) continue;
        const ek = `${edge.kind}|${edge.source}|${edge.target}`;
        if (laneEdgeKeys.has(ek)) continue;
        laneEdgeKeys.add(ek);
        if (!dagNodeMap.has(edge.target)) {
          const targetNode = allNodes.get(edge.target);
          if (targetNode) dagNodeMap.set(targetNode.id, { ...targetNode, outside: false, reference: false });
        }
        laneEdges.push({ ...edge });
      }
    }

    const rawDagNodes = [...dagNodeMap.values()];
    const rawById = new Map(rawDagNodes.map(n => [n.id, n]));
    // First pass detects which nodes are pure leaf delegation satellites attached to each hub
    layoutDag(rawDagNodes, laneEdges, {
      cardW: SWIM_CARD_WIDTH,
      cardH: SWIM_CARD_HEIGHT,
      colGap: SWIM_COL_GAP,
      rowGap: SWIM_ROW_GAP,
      stackVertically: true,
      layoutMode,
      compactBranches,
      satelliteRail: true,
      padX: 16,
      padY: 16,
    });

    // Compute fork-subtree collapse (safe: never hides nodes with uncollapsed external merge edges or containing focusId)
    const forkKidsBySrc = new Map();
    const primaryParentsByDst = new Map();
    for (const e of laneEdges) {
      if (e.kind === 'delegation' || e.isSatelliteEdge) continue;
      if (!rawById.has(e.source) || !rawById.has(e.target)) continue;
      if (!primaryParentsByDst.has(e.target)) primaryParentsByDst.set(e.target, []);
      primaryParentsByDst.get(e.target).push(e);
      if (e.kind === 'fork') {
        if (!forkKidsBySrc.has(e.source)) forkKidsBySrc.set(e.source, []);
        forkKidsBySrc.get(e.source).push(e.target);
      }
    }
    const hiddenForkIds = new Set();
    const forkTotalCount = new Map();
    const forkCollapsedNodes = new Set();
    for (const [pid, kids] of forkKidsBySrc.entries()) {
      forkTotalCount.set(pid, kids.length);
      if (!collapsedForkSet.has(pid)) continue;
      // Collect descendant fork-only subtree starting from kids
      const candidateSet = new Set();
      const q = [...kids];
      while (q.length) {
        const cur = q.shift();
        if (candidateSet.has(cur) || cur === pid) continue;
        // Skip merge targets that receive non-collapsed edges from outside
        const incoming = primaryParentsByDst.get(cur) || [];
        const hasExternalMerge = incoming.some(e => e.kind === 'merge' && e.source !== pid && !candidateSet.has(e.source));
        if (hasExternalMerge) continue;
        candidateSet.add(cur);
        for (const next of forkKidsBySrc.get(cur) || []) {
          if (!candidateSet.has(next)) q.push(next);
        }
        // Also hide leaf delegation satellites attached to hidden fork nodes
        const curNode = rawById.get(cur);
        for (const sid of curNode?.satelliteIds || []) candidateSet.add(sid);
      }
      // If selected/focused node lives inside the collapsed subtree, auto-reveal it
      if (focusId && candidateSet.has(focusId)) continue;
      if (candidateSet.size > 0) {
        forkCollapsedNodes.add(pid);
        for (const hid of candidateSet) hiddenForkIds.add(hid);
      }
    }

    // Build final visible node/edge list applying:
    //  1) per-hub collapse (hides all satellites under that hub unless focusId is inside)
    //  2) sidebar-style specialist grouping (2+ sessions of the same specialist collapse into one group header card)
    const hiddenSatIds = new Set();
    const hubTotalSat = new Map();
    const hubTotalGroups = new Map();
    const hubFocusInside = new Set();
    const groupNodes = [];
    const groupEdges = [];
    const replacedEdgeTargets = new Set();
    const groupedChildParents = new Map(); // childId -> groupNodeId

    for (const hub of rawDagNodes) {
      if (!hub.satelliteIds || hub.satelliteIds.length === 0) continue;
      const satNodes = hub.satelliteIds.map(sid => rawById.get(sid)).filter(Boolean);
      const byAgent = new Map();
      for (const sat of satNodes) {
        const { groupKey, label } = specialistGroupInfo(hub.id, sat);
        if (!byAgent.has(groupKey)) byAgent.set(groupKey, { groupKey, label, items: [] });
        byAgent.get(groupKey).items.push(sat);
      }
      hubTotalSat.set(hub.id, satNodes.length);
      hubTotalGroups.set(hub.id, byAgent.size);
      const focusInsideHub = Boolean(focusId && satNodes.some(s => s.id === focusId));
      if (focusInsideHub) hubFocusInside.add(hub.id);

      if (collapsedSet.has(hub.id) && !focusInsideHub) {
        for (const sat of satNodes) hiddenSatIds.add(sat.id);
        continue;
      }

      for (const g of byAgent.values()) {
        if (g.items.length < 2) continue;
        const sortedItems = [...g.items].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
        const latest = sortedItems[0];
        const groupId = `delgroup:${g.groupKey}`;
        const focusInsideGroup = Boolean(focusId && sortedItems.some(s => s.id === focusId));
        const isExpanded = Boolean(expandedGroupSet.has(g.groupKey) || focusInsideGroup);
        const cap = sortedItems.some(s => s.delegationMeta?.capability === 'write') ? 'write' : 'readonly';
        const totalRuns = sortedItems.reduce((sum, s) => sum + (s.delegationMeta?.runCount || 1), 0);
        const anyRunning = sortedItems.some(s => s.session?.state === 'running');
        const anyWaiting = sortedItems.some(s => s.session?.state === 'waiting_approval' || s.session?.state === 'waiting_input');
        const anyError = !anyRunning && !anyWaiting && sortedItems.every(s => s.session?.state === 'error');
        const model = latest.model || '';
        const engine = latest.engine || latest.provider || 'agy';

        groupNodes.push({
          id: groupId,
          isSatelliteGroup: true,
          hubId: hub.id,
          groupKey: g.groupKey,
          label: g.label,
          title: g.label,
          capability: cap,
          engine,
          provider: engine,
          model,
          count: sortedItems.length,
          totalRuns,
          memberIds: sortedItems.map(s => s.id),
          expanded: isExpanded,
          anyRunning,
          anyWaiting,
          anyError,
          updatedAt: Math.max(...sortedItems.map(s => s.updatedAt || s.createdAt || 0)),
          createdAt: Math.min(...sortedItems.map(s => s.createdAt || s.updatedAt || 0)),
          role: 'specialist-group',
          rank: 0,
        });
        groupEdges.push({
          source: hub.id,
          target: groupId,
          kind: 'delegation',
          isGroupEdge: true,
          agentName: g.label,
          engine,
          capability: cap,
          runCount: totalRuns,
          label: `委派 · ${g.label}${sortedItems.length > 1 ? ` (${sortedItems.length})` : ''}`,
          detail: `${g.label}（${sortedItems.length} 个会话${totalRuns > sortedItems.length ? ` · 共 ${totalRuns} 次委派` : ''}）`,
          cycle: false,
        });

        for (const member of sortedItems) {
          replacedEdgeTargets.add(member.id);
          if (isExpanded) {
            groupedChildParents.set(member.id, groupId);
            groupEdges.push({
              source: groupId,
              target: member.id,
              kind: 'delegation',
              isGroupChildEdge: true,
              agentName: g.label,
              engine: member.engine || engine,
              capability: member.delegationMeta?.capability || cap,
              runCount: member.delegationMeta?.runCount || 1,
              label: `委派 · ${g.label}`,
              detail: edgeSemanticDetail({
                kind: 'delegation',
                agentName: g.label,
                engine: member.engine || engine,
                capability: member.delegationMeta?.capability || cap,
                runCount: member.delegationMeta?.runCount || 1,
              }),
              cycle: false,
            });
          } else {
            hiddenSatIds.add(member.id);
          }
        }
      }
    }

    const dagNodes = [...rawDagNodes.filter(n => !hiddenSatIds.has(n.id) && !hiddenForkIds.has(n.id)), ...groupNodes.filter(g => !hiddenForkIds.has(g.hubId))];
    const visibleNodeIds = new Set(dagNodes.map(n => n.id));
    const visibleLaneEdges = [
      ...laneEdges.filter(e => visibleNodeIds.has(e.target) && visibleNodeIds.has(e.source) && !replacedEdgeTargets.has(e.target)),
      ...groupEdges.filter(e => visibleNodeIds.has(e.target) && visibleNodeIds.has(e.source)),
    ];
    const dagDimensions = dagNodes.length
      ? layoutDag(dagNodes, visibleLaneEdges, {
          cardW: SWIM_CARD_WIDTH,
          cardH: SWIM_CARD_HEIGHT,
          colGap: SWIM_COL_GAP,
          rowGap: SWIM_ROW_GAP,
          stackVertically: true,
          layoutMode,
          compactBranches,
          satelliteRail: true,
          padX: 16,
          padY: 16,
        })
      : { width: 0, height: 0 };

    // Restore hub totals, fork collapse totals & collapse state after final layout pass
    for (const n of dagNodes) {
      if (n.isSatelliteGroup) continue;
      n.totalSatelliteCount = hubTotalSat.get(n.id) || 0;
      n.totalSatelliteGroupCount = hubTotalGroups.get(n.id) || 0;
      n.satelliteCollapsed = n.totalSatelliteCount > 0 && collapsedSet.has(n.id) && !hubFocusInside.has(n.id);
      n.totalForkChildCount = forkTotalCount.get(n.id) || 0;
      n.forkCollapsed = forkCollapsedNodes.has(n.id);
      n.hiddenForkCount = n.forkCollapsed ? (forkKidsBySrc.get(n.id) || []).filter(kid => hiddenForkIds.has(kid)).length : 0;
    }

    // Refresh edge labels if cycle was detected during layout
    for (const edge of visibleLaneEdges) {
      if (edge.cycle) {
        edge.label = edgeSemanticLabel(edge);
        edge.shortLabel = edgeShortLabel(edge);
        edge.detail = edgeSemanticDetail(edge);
      }
    }
    if (visibleLaneEdges.some(e => e.cycle)) warnings.push('检测到循环来源关系，已用红色虚线标记并停止循环展开。');

    standaloneNodes.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    const latestUpdated = Math.max(0, ...bucket.nodes.map(n => n.updatedAt || n.createdAt || 0));

    swimlanes.push({
      key: bucket.key,
      path: bucket.path,
      name: bucket.name,
      activeVersion: bucket.activeVersion,
      versions: bucket.versions,
      totalCount: bucket.nodes.length,
      dagNodes,
      dagEdges: visibleLaneEdges,
      dagWidth: dagDimensions.width,
      dagHeight: dagDimensions.height,
      standaloneNodes,
      latestUpdated,
    });
  }

  swimlanes.sort((a, b) => {
    if (a.key === '__unassigned__') return 1;
    if (b.key === '__unassigned__') return -1;
    const aHasDag = a.dagNodes.length > 0 ? 1 : 0;
    const bHasDag = b.dagNodes.length > 0 ? 1 : 0;
    if (aHasDag !== bHasDag) return bHasDag - aHasDag;
    return b.latestUpdated - a.latestUpdated || a.name.localeCompare(b.name);
  });

  if (data.partial) warnings.push('当前会话目录尚未完整加载；画布仅展示已加载会话及已记录的来源。');

  return {
    swimlanes,
    allNodes,
    allEdges,
    upstreamById,
    downstreamById,
    lineageSetOf,
    forkCount: allEdges.filter(e => e.kind === 'fork' && (scopeSet.has(e.source) || scopeSet.has(e.target))).length,
    mergeCount: allEdges.filter(e => e.kind === 'merge' && (scopeSet.has(e.source) || scopeSet.has(e.target))).length,
    delegationCount: allEdges.filter(e => e.kind === 'delegation' && (scopeSet.has(e.source) || scopeSet.has(e.target))).length,
    hubCount: [...scopeSet].filter(id => allNodes.get(id)?.isHub).length,
    warnings: [...new Set(warnings)],
  };
}
