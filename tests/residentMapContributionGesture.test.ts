import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import { createMutableNumber } from '../lib/mutableNumber.ts';

type Gesture = { stateID: number; dy: number; vy: number };
type Handler = (event: null, gesture: Gesture) => void;

function loadMapHandlers() {
  const source = ts.createSourceFile('map.tsx', readFileSync(
    new URL('../app/(main)/map.tsx', import.meta.url), 'utf8',
  ), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = new Set([
    'settleContributions', 'closeMapPanels',
    'openHighlightedReportDetails', 'contributionPanResponder',
  ]);
  const declarations = source.statements.filter(ts.isFunctionDeclaration)
    .find((statement) => statement.name?.text === 'MapScreen')?.body?.statements
    .filter(ts.isVariableStatement)
    .filter((statement) => statement.declarationList.declarations.some(
      (declaration) => names.has(declaration.name.getText(source)) ||
        declaration.name.getText(source) === '[activeContributionGesture]',
    )).map((statement) => statement.getText(source));
  assert.ok(declarations);
  const gestureState = source.statements.filter(ts.isFunctionDeclaration)
    .find((statement) => statement.name?.text === 'createContributionGestureState');

  let closeDetails: string | undefined;
  function visit(node: ts.Node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === 'ReportMapDetailSheet') {
      const attribute = node.attributes.properties.find(
        (prop) => ts.isJsxAttribute(prop) && prop.name.getText(source) === 'onClose',
      );
      if (attribute && ts.isJsxAttribute(attribute) && attribute.initializer &&
          ts.isJsxExpression(attribute.initializer)) {
        closeDetails = attribute.initializer.expression?.getText(source);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(closeDetails);
  const code = ts.transpileModule([
    gestureState?.getText(source),
    ...declarations,
    `Object.assign(handlers, { contributionPanResponder, openHighlightedReportDetails, closeDetails: ${closeDetails} });`,
  ].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

  const offsets = { collapsed: 300, medium: 150, expanded: 0 };
  const states = ['collapsed', 'medium', 'expanded'] as const;
  let panel: typeof states[number] = 'collapsed';
  let offset = offsets.collapsed;
  let detailsVisible = false;
  const nativeCallbacks: (() => void)[] = [];
  const handlers = {} as {
    contributionPanResponder: Record<string, Handler>;
    openHighlightedReportDetails: () => void;
    closeDetails: () => void;
  };
  // Callbacks capture the offset when stopped and are delivered on demand.
  const context = {
    handlers,
    useState: (create: () => unknown) => [create()],
    useCallback: (callback: unknown) => callback,
    useMemo: (create: () => unknown) => create(),
    PanResponder: { create: (gestureHandlers: unknown) => gestureHandlers },
    Animated: { spring: (_value: unknown, config: { toValue: number }) => ({
      start: () => { offset = config.toValue; },
    }) },
    contributionOffsets: offsets,
    CONTRIBUTION_PANEL_STATES: states,
    contributionPanelStateIndex: createMutableNumber(),
    dragStartOffset: createMutableNumber(),
    contributionTranslateY: {
      stopAnimation(callback: (value: number) => void) {
        const stoppedOffset = offset;
        nativeCallbacks.push(() => callback(stoppedOffset));
      },
      setValue(value: number) { offset = value; },
    },
    get contributionPanelState() { return panel; },
    get shouldHideMapFilters() { return detailsVisible; },
    highlightedReport: { id: 'synthetic-report' },
    setSelectedReportIds() {},
    setFullReportVisible(visible: boolean) { detailsVisible = visible; },
    setMapFilterVisible() {},
    setContributionPanelState(next: typeof panel) { panel = next; },
  };
  runInNewContext(code, context);
  return {
    swipe(name: string, gesture: Gesture) { handlers.contributionPanResponder[name](null, gesture); },
    flushNativeCallback() {
      const callback = nativeCallbacks.shift();
      assert.ok(callback, 'Expected a pending animation callback');
      callback();
    },
    openDetails: handlers.openHighlightedReportDetails,
    closeDetails: handlers.closeDetails,
    snapshot: () => ({ panel, offset, detailsVisible }),
  };
}

const up = { stateID: 1, dy: -80, vy: -0.5 };

test('ordinary swipes open and close the contribution panel after native resets the release event', () => {
  const map = loadMapHandlers();
  for (const [gesture, draggedOffset, panel, offset] of [
    [{ stateID: 1, dy: -60, vy: -0.5 }, 240, 'medium', 150],
    [{ stateID: 2, dy: 60, vy: 0.5 }, 210, 'collapsed', 300],
  ] as const) {
    const nativeGesture: Gesture = { ...gesture };
    map.swipe('onPanResponderGrant', nativeGesture);
    map.flushNativeCallback();
    map.swipe('onPanResponderMove', nativeGesture);
    assert.equal(map.snapshot().offset, draggedOffset);
    map.swipe('onPanResponderRelease', nativeGesture);
    nativeGesture.dy = 0;
    nativeGesture.vy = 0;
    map.flushNativeCallback();
    assert.deepEqual(map.snapshot(), { panel, offset, detailsVisible: false });
  }
});

test('opening report details cancels a delayed contribution release', () => {
  const map = loadMapHandlers();
  map.swipe('onPanResponderGrant', up);
  map.flushNativeCallback();
  map.swipe('onPanResponderRelease', up);
  map.flushNativeCallback();
  const nextSwipe = { ...up, stateID: 2 };
  map.swipe('onPanResponderGrant', nextSwipe);
  map.flushNativeCallback();
  map.swipe('onPanResponderRelease', nextSwipe);

  map.openDetails();
  assert.deepEqual(map.snapshot(), { panel: 'collapsed', offset: 300, detailsVisible: true });
  map.flushNativeCallback();
  map.closeDetails();
  assert.deepEqual(map.snapshot(), { panel: 'collapsed', offset: 300, detailsVisible: false });
});

test('opening details resets a partially dragged panel and ignores stale gesture events', () => {
  const map = loadMapHandlers();
  map.swipe('onPanResponderGrant', up);
  map.flushNativeCallback();
  map.swipe('onPanResponderMove', up);
  assert.deepEqual(map.snapshot(), { panel: 'collapsed', offset: 220, detailsVisible: false });

  map.openDetails();
  map.swipe('onPanResponderMove', up);
  map.swipe('onPanResponderTerminate', up);
  map.closeDetails();
  assert.deepEqual(map.snapshot(), { panel: 'collapsed', offset: 300, detailsVisible: false });
});
