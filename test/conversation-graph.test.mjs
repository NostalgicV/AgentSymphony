import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSwimlaneGraph } from '../src/core/conversation-graph.mjs';

function makeForkTreeFixture() {
  const cwd = 'D:\\DemoRepo';
  const sessions = [
    { id: 'agy:local:root', title: 'Root', cwd, updatedAt: 100 },
    { id: 'agy:local:b1', title: 'Branch 1', cwd, updatedAt: 99 },
    { id: 'agy:local:b2', title: 'Branch 2', cwd, updatedAt: 98 },
    { id: 'agy:local:b3', title: 'Branch 3', cwd, updatedAt: 97 },
    { id: 'agy:local:b4', title: 'Branch 4', cwd, updatedAt: 96 },
    { id: 'agy:local:b5', title: 'Branch 5', cwd, updatedAt: 95 },
    { id: 'agy:local:merge1', title: 'Merged', cwd, updatedAt: 94 },
  ];
  const store = {
    sessions: {
      'agy:local:root': { project: cwd },
      'agy:local:b1': { project: cwd, forkFrom: { sessionId: 'agy:local:root', mode: 'native', point: { kind: 'turn', turnId: 'step-1' } } },
      'agy:local:b2': { project: cwd, forkFrom: { sessionId: 'agy:local:root', mode: 'native', point: { kind: 'turn', turnId: 'step-1' } } },
      'agy:local:b3': { project: cwd, forkFrom: { sessionId: 'agy:local:root', mode: 'native', point: { kind: 'turn', turnId: 'step-1' } } },
      'agy:local:b4': { project: cwd, forkFrom: { sessionId: 'agy:local:root', mode: 'native', point: { kind: 'turn', turnId: 'step-1' } } },
      'agy:local:b5': { project: cwd, forkFrom: { sessionId: 'agy:local:root', mode: 'native', point: { kind: 'turn', turnId: 'step-1' } } },
      'agy:local:merge1': { project: cwd, mergeId: 'm1' },
    },
    merges: {
      m1: {
        sources: [
          { sessionId: 'agy:local:b1', messageCount: 10 },
          { sessionId: 'agy:local:b2', messageCount: 20 },
        ],
      },
    },
    delegations: {},
    sessionPrefs: {},
    tasks: {},
  };
  return { sessions, store };
}

test('buildSwimlaneGraph supports fork subtree collapse while keeping merge targets visible and auto-revealing focusId', () => {
  const data = makeForkTreeFixture();
  const full = buildSwimlaneGraph(data);
  const fullLane = full.swimlanes[0];
  assert.equal(fullLane.dagNodes.length, 7);

  // Collapsing root hides pure fork leaves (b3, b4, b5) while keeping b1/b2/merge1 safe if external or merge connected
  const collapsed = buildSwimlaneGraph(data, { collapsedForkIds: ['agy:local:root'] });
  const cLane = collapsed.swimlanes[0];
  const rootNode = cLane.dagNodes.find(n => n.id === 'agy:local:root');
  assert.equal(rootNode.totalForkChildCount, 5);
  assert.equal(rootNode.forkCollapsed, true);
  assert.ok(!cLane.dagNodes.some(n => n.id === 'agy:local:b3'));
  assert.ok(!cLane.dagNodes.some(n => n.id === 'agy:local:b4'));
  assert.ok(!cLane.dagNodes.some(n => n.id === 'agy:local:b5'));
  assert.ok(cLane.dagNodes.some(n => n.id === 'agy:local:merge1'));

  // Focusing a node inside the collapsed subtree auto-reveals it
  const revealed = buildSwimlaneGraph(data, { collapsedForkIds: ['agy:local:root'], focusId: 'agy:local:b4' });
  assert.ok(revealed.swimlanes[0].dagNodes.some(n => n.id === 'agy:local:b4'));
});

test('buildSwimlaneGraph supports top-down tree layout, compact 2-col leaf packing, and edge pill de-overlap', () => {
  const cwd = 'D:\\DemoRepo';
  const sessions = [
    { id: 'agy:local:root', title: 'Root', cwd, updatedAt: 100 },
    ...['a', 'b', 'c', 'd', 'e', 'f'].map((k, i) => ({
      id: `agy:local:${k}`,
      title: `Leaf ${k}`,
      cwd,
      updatedAt: 99 - i,
    })),
  ];
  const store = {
    sessions: {
      'agy:local:root': { project: cwd },
      ...Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map(k => [
        `agy:local:${k}`,
        { project: cwd, forkFrom: { sessionId: 'agy:local:root', mode: 'native', point: { kind: 'turn', turnId: 'step-1' } } },
      ])),
    },
    merges: {},
    delegations: {},
    sessionPrefs: {},
    tasks: {},
  };
  const data = { sessions, store };

  // Compact 2-col DAG packing reduces height significantly vs single vertical stack
  const single = buildSwimlaneGraph(data, { layoutMode: 'dag', compactBranches: false });
  const compact = buildSwimlaneGraph(data, { layoutMode: 'dag', compactBranches: true });
  assert.ok(
    compact.swimlanes[0].dagHeight < single.swimlanes[0].dagHeight * 0.72,
    `Expected compact height ${compact.swimlanes[0].dagHeight} < 72% of ${single.swimlanes[0].dagHeight}`,
  );

  // Compact 2-col edges targeting right sub-column route cleanly through empty horizontal gutters & mid-col gap
  const cLane = compact.swimlanes[0];
  const col2Edges = cLane.dagEdges.filter(e => e.compactRoute?.kind === 'dag-col2');
  assert.equal(col2Edges.length, 3, 'Expected 3 right sub-column edges to use gutter routing');
  for (const e of col2Edges) {
    const { gutterY, midColX } = e.compactRoute;
    for (const n of cLane.dagNodes) {
      const w = n.cardW || 256;
      const h = n.cardH || 172;
      assert.ok(!(gutterY >= n.y && gutterY <= n.y + h), `gutterY ${gutterY} intersects card ${n.id} [${n.y}, ${n.y + h}]`);
      assert.ok(!(midColX >= n.x && midColX <= n.x + w), `midColX ${midColX} intersects card ${n.id} [${n.x}, ${n.x + w}]`);
      assert.ok(
        !(e.pillX >= n.x && e.pillX <= n.x + w && e.pillY >= n.y && e.pillY <= n.y + h),
        `pill (${e.pillX}, ${e.pillY}) overlaps card ${n.id}`,
      );
    }
  }

  // Tree layout puts leaves below root (y > root.y) and routes row-2 leaves through clean vertical/horizontal gutters
  const tree = buildSwimlaneGraph(data, { layoutMode: 'tree', compactBranches: true });
  const tLane = tree.swimlanes[0];
  const tRoot = tLane.dagNodes.find(n => n.id === 'agy:local:root');
  const tLeaf = tLane.dagNodes.find(n => n.id === 'agy:local:a');
  assert.ok(tLeaf.y > tRoot.y, `Expected leaf.y (${tLeaf.y}) > root.y (${tRoot.y}) in tree layout`);
  const row2Edges = tLane.dagEdges.filter(e => e.compactRoute?.kind === 'tree-row2');
  assert.equal(row2Edges.length, 3, 'Expected 3 row-2 edges to use tree gutter routing');
  for (const e of row2Edges) {
    const { gutterX, midRowY } = e.compactRoute;
    for (const n of tLane.dagNodes) {
      const w = n.cardW || 256;
      const h = n.cardH || 172;
      assert.ok(!(midRowY >= n.y && midRowY <= n.y + h), `midRowY ${midRowY} intersects card ${n.id}`);
      assert.ok(!(gutterX >= n.x && gutterX <= n.x + w), `gutterX ${gutterX} intersects card ${n.id}`);
    }
  }

  // Every edge has shortLabel and pill coordinates with no harsh vertical pileup
  const edges = tLane.dagEdges;
  assert.equal(edges.length, 6);
  for (const e of edges) {
    assert.ok(e.shortLabel, 'edge should have shortLabel');
    assert.ok(Number.isFinite(e.pillX) && Number.isFinite(e.pillY), 'edge should have pill coordinates');
  }
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 1; j < edges.length; j++) {
      if (Math.abs(edges[i].pillX - edges[j].pillX) < 96) {
        assert.ok(Math.abs(edges[i].pillY - edges[j].pillY) >= 24, 'overlapping edge pills detected');
      }
    }
  }
});
