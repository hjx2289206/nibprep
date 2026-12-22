import { describe, expect, it } from 'vitest';
import {
  PAPER_BLOCK_MAX_COORDINATE,
  PAPER_BLOCK_MIN_COORDINATE,
  PAPER_LINE_MAX_COORDINATE,
  PAPER_LINE_MIN_LINES,
  PAPER_LINE_PAD_LEFT,
  PAPER_LINE_PAD_TOP,
  PAPER_LOGICAL_HEIGHT,
  PAPER_LOGICAL_WIDTH,
  PAPER_PEN_BASE_SIZE,
  PAPER_WORD_ANCHOR_UNIT,
  clampPaperBlockPoints,
  clientPointToBlockUnit,
  clientPointToLineUnit,
  clientPointToWordAnchorUnit,
  computeLineInkFitScale,
  computeWritingLines,
  convertWordAnchorPointsToBlock,
  encodeWordAnchorBlockId,
  encodeWordRangeAnchorBlockId,
  paperAnchorBaseBlockId,
  paperPointToPageCss,
  paperStrokeWidthCss,
  parseWordAnchorBlockId,
  parseWordRangeAnchorBlockId,
  pickInkBlockAt,
  projectWordRangeRuns,
  resolveHorizontalWordRange,
  roundPaperCoordinate,
  strokeInkSpace,
  syntheticWordAnchorRect,
  wordAnchorPointsInRange,
  writingPageHeight,
  type PaperInkGeometry,
} from '../shared/paperInk.js';
import { validateExamInk } from '../server/services/examService.js';
import {
  decodeInkData,
  encodeInkData,
  validInkAnchorBlockId,
  validInkCoordinates,
  validInkUnit,
} from '../server/services/inkData.js';

function lineGeometry(lineSpacing = 36, width = 500, height = 900): PaperInkGeometry {
  return {
    width,
    height,
    lineSpacing,
    padTop: PAPER_LINE_PAD_TOP,
    padLeft: PAPER_LINE_PAD_LEFT,
    padBottom: 28,
  };
}

describe('writing line_unit_v2 geometry', () => {
  it('computes fixed-spacing line counts with min 14 lines and max 2400px page height', () => {
    expect(computeWritingLines(200, 36)).toBe(PAPER_LINE_MIN_LINES);
    expect(computeWritingLines(PAPER_LINE_PAD_TOP + 28 + 20 * 36, 36)).toBe(20);
    expect(computeWritingLines(900, 36)).toBe(23);
    expect(computeWritingLines(9999, 36)).toBe(Math.floor((2400 - 52) / 36));
    expect(computeWritingLines(9999, 38)).toBe(Math.floor((2400 - 52) / 38));
    expect(writingPageHeight(computeWritingLines(900, 36), 36)).toBeLessThanOrEqual(2400);
    expect(writingPageHeight(20, 36)).toBe(20 * 36 + 52);
    expect(writingPageHeight(2, 36)).toBe(PAPER_LINE_MIN_LINES * 36 + 52);
  });

  it('maps client coordinates to line units with pad offsets and cancels pinch zoom', () => {
    const rect = { left: 100, top: 40 };
    const [x, y] = clientPointToLineUnit(
      rect.left + PAPER_LINE_PAD_LEFT,
      rect.top + PAPER_LINE_PAD_TOP,
      rect,
      1,
      36,
    );
    expect(x).toBe(0);
    expect(y).toBe(0);
    const zoomed = clientPointToLineUnit(
      rect.left + PAPER_LINE_PAD_LEFT * 2 + 3 * 36 * 2,
      rect.top + PAPER_LINE_PAD_TOP * 2 + 2 * 36 * 2,
      rect,
      2,
      36,
    );
    expect(zoomed[0]).toBeCloseTo(300, 5);
    expect(zoomed[1]).toBeCloseTo(200, 5);
  });

  it('clamps line coordinates and keeps the same line y after screen rotation/resize', () => {
    const [x, y] = clientPointToLineUnit(-100, -100, { left: 0, top: 0 }, 1, 36);
    expect(x).toBe(0);
    expect(y).toBe(0);
    const oversize = clientPointToLineUnit(99999, 99999, { left: 0, top: 0 }, 1, 36);
    expect(oversize).toEqual([PAPER_LINE_MAX_COORDINATE, PAPER_LINE_MAX_COORDINATE]);

    const portrait = paperPointToPageCss('line_100', [200, 800, 0.5], lineGeometry(36, 500, 900));
    const landscape = paperPointToPageCss('line_100', [200, 800, 0.5], lineGeometry(36, 900, 600));
    expect(portrait).not.toBeNull();
    expect(landscape).not.toBeNull();
    expect(portrait![1]).toBeCloseTo(PAPER_LINE_PAD_TOP + 8 * 36, 5);
    expect(landscape![1]).toBeCloseTo(portrait![1], 5);
    expect(portrait![0]).toBeCloseTo(PAPER_LINE_PAD_LEFT + 2 * 36, 5);
  });

  it('scales stroke width by fixed line spacing rather than canvas width', () => {
    const wide = lineGeometry(36, 1200, 900);
    const narrow = lineGeometry(36, 360, 900);
    expect(paperStrokeWidthCss('pen', 6, 'line_100', wide)).toBeCloseTo(
      paperStrokeWidthCss('pen', 6, 'line_100', narrow),
      5,
    );
    expect(paperStrokeWidthCss('pen', undefined, 'line_100', wide)).toBeCloseTo(
      PAPER_PEN_BASE_SIZE * 0.36,
      5,
    );
  });
});

describe('reading block_1000 anchoring', () => {
  const blocks = [
    { id: 'para-A', x: 10, y: 100, width: 300, height: 100 },
    { id: 'q-36', x: 10, y: 210, width: 300, height: 60 },
  ];

  it('accepts semantic block points beyond block bounds for adjacent text and rounds to 0.1', () => {
    const [x, y] = clientPointToBlockUnit(160, 160, {
      left: 10,
      top: 100,
      width: 300,
      height: 100,
    });
    expect(x).toBe(500);
    expect(y).toBe(600);
    expect(roundPaperCoordinate(x)).toBe(500);
    const outsideRight = clientPointToBlockUnit(2000, 100, {
      left: 10,
      top: 100,
      width: 300,
      height: 100,
    });
    expect(outsideRight[0]).toBe(PAPER_BLOCK_MAX_COORDINATE);
    const outsideLeft = clientPointToBlockUnit(-5000, 5000, {
      left: 10,
      top: 100,
      width: 300,
      height: 100,
    });
    expect(outsideLeft).toEqual([PAPER_BLOCK_MIN_COORDINATE, PAPER_BLOCK_MAX_COORDINATE]);
  });

  it('picks containing smallest block, falls back to nearest adjacent block, and skips empty lists', () => {
    expect(pickInkBlockAt(blocks, 50, 150)?.id).toBe('para-A');
    expect(pickInkBlockAt(blocks, 50, 207)?.id).toBe('q-36');
    expect(pickInkBlockAt(blocks, 5000, 5000)?.id).toBe('q-36');
    expect(pickInkBlockAt([], 10, 10)).toBeNull();
    const nested = [
      { id: 'outer', x: 0, y: 0, width: 400, height: 200 },
      { id: 'inner', x: 20, y: 20, width: 100, height: 80 },
    ];
    expect(pickInkBlockAt(nested, 30, 30)?.id).toBe('inner');
  });

  it('maps block-local ink to current block DOM rect and scales with reflow height', () => {
    const geometry: PaperInkGeometry = {
      width: 500,
      height: 900,
      blocks: { 'para-A': { x: 20, y: 40, width: 400, height: 100 } },
    };
    expect(paperPointToPageCss('block_1000', [250, 500, 0.5], geometry, 'para-A')).toEqual([
      120,
      90,
      0.5,
    ]);
    const taller: PaperInkGeometry = {
      ...geometry,
      blocks: { 'para-A': { x: 20, y: 40, width: 400, height: 200 } },
    };
    expect(paperPointToPageCss('block_1000', [250, 500, 0.5], taller, 'para-A')?.[1]).toBe(140);
    expect(paperPointToPageCss('block_1000', [250, 500, 0.5], geometry, 'missing')).toBeNull();
  });

  it('encodes stable word-order anchors and falls back to the paragraph base id safely', () => {
    const encoded = encodeWordAnchorBlockId('para-B-3', 12);
    expect(encoded).toBe('para-B-3#w12');
    expect(parseWordAnchorBlockId(encoded)).toEqual({ blockId: 'para-B-3', wordIndex: 12 });
    expect(parseWordAnchorBlockId('para-B-3')).toBeNull();
    expect(parseWordAnchorBlockId('para-B-3#w')).toBeNull();
    expect(parseWordAnchorBlockId('para-B-3#w-1')).toBeNull();
    expect(parseWordAnchorBlockId('#w12')).toBeNull();
    expect(paperAnchorBaseBlockId(encoded)).toBe('para-B-3');
    expect(paperAnchorBaseBlockId('q-36')).toBe('q-36');
  });

  it('records word-relative CSS pixel offsets independent of zoom and preserves stroke shape after reflow', () => {
    const [x, y] = clientPointToWordAnchorUnit(120, 150, { left: 100, top: 100 }, 1);
    expect([x, y]).toEqual([20, 50]);
    const zoomed = clientPointToWordAnchorUnit(100 + 40, 100 + 100, { left: 100, top: 100 }, 2);
    expect(zoomed[0]).toBeCloseTo(20, 5);
    expect(zoomed[1]).toBeCloseTo(50, 5);

    const encoded = encodeWordAnchorBlockId('para-B-3', 4);
    const before: PaperInkGeometry = {
      width: 500,
      height: 900,
      blocks: { [encoded]: syntheticWordAnchorRect({ x: 40, y: 100, width: 60, height: 20 }) },
    };
    const afterReflow: PaperInkGeometry = {
      width: 500,
      height: 900,
      blocks: { [encoded]: syntheticWordAnchorRect({ x: 20, y: 220, width: 80, height: 28 }) },
    };
    const points: [number, number, number][] = [
      [5, 12, 0.5],
      [45, 13, 0.6],
      [75, 14, 0.7],
    ];
    const mappedBefore = points.map((point) =>
      paperPointToPageCss('block_1000', point, before, encoded),
    );
    const mappedAfter = points.map((point) =>
      paperPointToPageCss('block_1000', point, afterReflow, encoded),
    );
    expect(mappedBefore[0]).toEqual([45, 112, 0.5]);
    expect(mappedAfter[0]).toEqual([25, 232, 0.5]);
    for (let i = 1; i < points.length; i += 1) {
      expect(mappedAfter[i]![0] - mappedAfter[i - 1]![0]).toBeCloseTo(
        mappedBefore[i]![0] - mappedBefore[i - 1]![0],
        5,
      );
      expect(mappedAfter[i]![1] - mappedAfter[i - 1]![1]).toBeCloseTo(
        mappedBefore[i]![1] - mappedBefore[i - 1]![1],
        5,
      );
    }
    expect(syntheticWordAnchorRect({ x: 1, y: 2, width: 9, height: 9 })).toEqual({
      x: 1,
      y: 2,
      width: PAPER_WORD_ANCHOR_UNIT,
      height: PAPER_WORD_ANCHOR_UNIT,
    });
  });

  it('keeps word-anchor widths consistent and falls back to paragraph units for overlong strokes', () => {
    const encoded = encodeWordAnchorBlockId('para-B-3', 4);
    const geometry: PaperInkGeometry = {
      width: 600,
      height: 900,
      blocks: { [encoded]: syntheticWordAnchorRect({ x: 40, y: 100, width: 60, height: 20 }) },
    };
    expect(paperStrokeWidthCss('pen', 6, 'block_1000', geometry, encoded)).toBeCloseTo(
      paperStrokeWidthCss('pen', 6, 'page', geometry),
      5,
    );
    expect(wordAnchorPointsInRange([[0, 0, 0.5], [2000, -1000, 0.5]])).toBe(true);
    expect(wordAnchorPointsInRange([[2001, 0, 0.5]])).toBe(false);
    expect(clampPaperBlockPoints([[-2000, 5000, 0.5]])).toEqual([[-1000, 2000, 0.5]]);

    const wordRect = { x: 100, y: 200, width: 60, height: 20 };
    const blockRect = { x: 20, y: 100, width: 400, height: 300 };
    const wordPoints: [number, number, number][] = [
      [0, 0, 0.5],
      [120, 30, 0.6],
    ];
    const converted = convertWordAnchorPointsToBlock(wordPoints, wordRect, blockRect);
    expect(converted).not.toBeNull();
    expect(converted).toEqual([
      [200, 333.3, 0.5],
      [500, 433.3, 0.6],
    ]);
    const blockGeometry: PaperInkGeometry = {
      width: 600,
      height: 900,
      blocks: { 'para-B-3': { x: blockRect.x, y: blockRect.y, width: blockRect.width, height: blockRect.height } },
    };
    const mapped = converted!.map((point) =>
      paperPointToPageCss('block_1000', point, blockGeometry, 'para-B-3'),
    );
    expect(mapped[0]![0]).toBeCloseTo(wordRect.x, 1);
    expect(mapped[0]![1]).toBeCloseTo(wordRect.y, 1);
    expect(mapped[1]![0]).toBeCloseTo(wordRect.x + 120, 1);
    expect(mapped[1]![1]).toBeCloseTo(wordRect.y + 30, 1);
    expect(convertWordAnchorPointsToBlock(wordPoints, { ...wordRect, width: 0 }, blockRect)).toBeNull();
  });

  it('maps legacy page coordinates and identifies strokes without unit as page space', () => {
    expect(strokeInkSpace({ unit: undefined })).toBe('page');
    expect(strokeInkSpace({ unit: 'line_100' })).toBe('line_100');
    expect(strokeInkSpace({ unit: 'block_1000', anchorBlockId: 'p1' })).toBe('block_1000');
    expect(strokeInkSpace({ unit: 'block_1000' })).toBe('page');
    const geometry: PaperInkGeometry = { width: 600, height: 850 };
    expect(
      paperPointToPageCss('page', [PAPER_LOGICAL_WIDTH / 2, PAPER_LOGICAL_HEIGHT / 2, 0.4], geometry),
    ).toEqual([300, 425, 0.4]);
  });
});

describe('ink serialization and exam validation boundaries', () => {
  const points: [number, number, number][] = [
    [10, 20, 0.5],
    [30, 40, 0.7],
  ];

  it('round-trips legacy, width, line_100 and block_1000 metadata without changing legacy arrays', () => {
    expect(encodeInkData({ points })).toBe(JSON.stringify(points));
    expect(decodeInkData(JSON.stringify(points))).toEqual({ points });

    const widthEncoded = encodeInkData({ points, width: 6 });
    expect(decodeInkData(widthEncoded)).toEqual({ points, width: 6 });

    const lineEncoded = encodeInkData({ points, width: 3, unit: 'line_100' });
    expect(decodeInkData(lineEncoded)).toEqual({ points, width: 3, unit: 'line_100' });

    const blockEncoded = encodeInkData({
      points: [[100, 200, 0.5]],
      unit: 'block_1000',
      anchorBlockId: 'para-B',
    });
    expect(decodeInkData(blockEncoded)).toEqual({
      points: [[100, 200, 0.5]],
      unit: 'block_1000',
      anchorBlockId: 'para-B',
    });

    const droppedAnchor = encodeInkData({
      points,
      unit: 'line_100',
      anchorBlockId: 'should-not-persist',
    });
    expect(decodeInkData(droppedAnchor)).toEqual({ points, unit: 'line_100' });
    expect(validInkUnit('block_1000')).toBe(true);
    expect(validInkUnit('page')).toBe(false);
    expect(validInkAnchorBlockId('')).toBe(false);
    expect(validInkAnchorBlockId('x'.repeat(129))).toBe(false);
  });

  it('enforces per-space coordinate bounds while allowing wide line-unit pages', () => {
    expect(validInkCoordinates(undefined, 1200, 1700)).toBe(true);
    expect(validInkCoordinates(undefined, 1201, 1700)).toBe(false);
    expect(validInkCoordinates('line_100', 5000, 6000)).toBe(true);
    expect(validInkCoordinates('line_100', PAPER_LINE_MAX_COORDINATE + 1, 0)).toBe(false);
    expect(validInkCoordinates('block_1000', -500, 1500)).toBe(true);
    expect(validInkCoordinates('block_1000', PAPER_BLOCK_MIN_COORDINATE - 1, 0)).toBe(false);
    expect(validInkCoordinates('block_1000', Number.NaN, 0)).toBe(false);
  });

  it('validates exam strokes strictly but preserves new space metadata through validation', () => {
    const base = {
      strokeId: 's1',
      pageNo: 1,
      tool: 'pen' as const,
      color: '#1f2937',
    };
    const line = validateExamInk([
      { ...base, unit: 'line_100', width: 6, points: [[5000, 6000, 0.5]] },
    ]);
    expect(line.ok).toBe(true);
    if (line.ok) {
      expect(line.value[0]).toMatchObject({ unit: 'line_100', width: 6 });
    }
    const block = validateExamInk([
      { ...base, unit: 'block_1000', anchorBlockId: 'para-A', points: [[100, 200, 0.5]] },
    ]);
    expect(block.ok).toBe(true);
    if (block.ok) {
      expect(block.value[0]).toMatchObject({ unit: 'block_1000', anchorBlockId: 'para-A' });
    }
    expect(
      validateExamInk([{ ...base, unit: 'block_1000', points: [[100, 200, 0.5]] }]).ok,
    ).toBe(false);
    expect(
      validateExamInk([{ ...base, unit: 'block_1000', anchorBlockId: '', points: [[1, 2, 0.5]] }]).ok,
    ).toBe(false);
    expect(
      validateExamInk([{ ...base, unit: 'line_100', anchorBlockId: 'para-A', points: [[1, 2, 0.5]] }]).ok,
    ).toBe(false);
    expect(validateExamInk([{ ...base, unit: 'page', points: [[1, 2, 0.5]] }]).ok).toBe(false);
    expect(validateExamInk([{ ...base, points: [[1201, 0, 0.5]] }]).ok).toBe(false);
    expect(validateExamInk([{ ...base, points: [[0, 0, 1.1]] }]).ok).toBe(false);
    expect(validateExamInk([{ ...base, points: [[0, Number.POSITIVE_INFINITY, 0.5]] }]).ok).toBe(false);
  });

  it('encodes multi-word ranges and splits wrapped highlights cleanly across narrow portrait lines', () => {
    const rangeId = encodeWordRangeAnchorBlockId('para-A', 8, 4);
    expect(rangeId).toBe('para-A#w4-8');
    expect(parseWordRangeAnchorBlockId(rangeId)).toEqual({
      blockId: 'para-A',
      startWordIndex: 4,
      endWordIndex: 8,
    });
    expect(parseWordAnchorBlockId(rangeId)).toEqual({ blockId: 'para-A', wordIndex: 4 });
    expect(paperAnchorBaseBlockId(rangeId)).toBe('para-A');

    // Words 4..5 sit on line 1 (y=100), words 6..7 wrap onto line 2 (y=128) on a 390px screen.
    const runs = projectWordRangeRuns(
      [
        { x: 240, y: 100, width: 60, height: 20 },
        { x: 306, y: 100, width: 54, height: 20 },
        { x: 20, y: 128, width: 70, height: 20 },
        { x: 96, y: 128, width: 64, height: 20 },
      ],
      'highlight',
    );
    expect(runs).toHaveLength(2);
    expect(runs[0][0][0]).toBe(238);
    expect(runs[0][2][0]).toBe(362);
    expect(runs[0][0][1]).toBe(110);
    expect(runs[1][0][0]).toBe(18);
    expect(runs[1][2][0]).toBe(162);
    expect(runs[1][0][1]).toBe(138);
  });

  it('fits wide-tablet line_100 writing ink horizontally without clipping on narrow phone screens', () => {
    const wideStroke = {
      strokeId: 's-wide',
      pageNo: 1,
      tool: 'pen' as const,
      color: '#1f2937',
      unit: 'line_100' as const,
      points: [[100, 100, 0.5], [1900, 100, 0.5]] as [number, number, number][],
    };
    const tabletGeom: PaperInkGeometry = { width: 820, height: 900, lineSpacing: 36 };
    const phoneGeom: PaperInkGeometry = { width: 350, height: 900, lineSpacing: 36 };
    expect(computeLineInkFitScale([wideStroke], tabletGeom)).toBe(1);
    const phoneScale = computeLineInkFitScale([wideStroke], phoneGeom);
    expect(phoneScale).toBeLessThan(1);
    expect(phoneScale).toBeGreaterThanOrEqual(0.35);
    const mappedEnd = paperPointToPageCss('line_100', [1900, 100, 0.5], {
      ...phoneGeom,
      lineFitScaleX: phoneScale,
    });
    expect(mappedEnd![0]).toBeLessThanOrEqual(phoneGeom.width - 9.5);

    // P0 #1: Inverse transform on narrow screen lands at exact pointer x with 0px offset.
    const pointerClientX = 268;
    const pointerClientY = 120;
    const canvasRect = { left: 12, top: 40 };
    const [logicalX, logicalY] = clientPointToLineUnit(
      pointerClientX,
      pointerClientY,
      canvasRect,
      1,
      36,
      phoneScale,
    );
    const renderedBack = paperPointToPageCss('line_100', [logicalX, logicalY, 0.5], {
      ...phoneGeom,
      lineFitScaleX: phoneScale,
    });
    expect(renderedBack![0]).toBeCloseTo(pointerClientX - canvasRect.left, 4);
    expect(renderedBack![1]).toBeCloseTo(pointerClientY - canvasRect.top, 4);

    // Erasing the widest stroke keeps the exact same narrow-screen scale (0px jump!).
    const scaleAfterErase = computeLineInkFitScale([], phoneGeom);
    expect(scaleAfterErase).toBe(phoneScale);
  });

  it('rejects circles, diagonal sweeps, cross-paragraph scribbles, and line-2 spillover from word-range conversion', () => {
    const blockRect = { x: 20, y: 100, width: 500, height: 60 };
    const wordRects = [
      // Line 1 (y=100..120)
      { x: 20, y: 100, width: 50, height: 20 },
      { x: 78, y: 100, width: 55, height: 20 },
      { x: 141, y: 100, width: 60, height: 20 },
      // Line 2 (y=130..150)
      { x: 20, y: 130, width: 50, height: 20 },
      { x: 78, y: 130, width: 55, height: 20 },
      { x: 141, y: 130, width: 60, height: 20 },
    ];

    // 1. Valid horizontal underline along line 1 -> converts cleanly to words 0..2 only (no line 2 spillover).
    const underline = resolveHorizontalWordRange(
      [
        [24, 121],
        [95, 122],
        [195, 121],
      ],
      wordRects,
      blockRect,
      'pen',
    );
    expect(underline).toEqual({ startWordIndex: 0, endWordIndex: 2 });

    // 2. Closed red circle around words -> rejected (stays freehand).
    const circle = resolveHorizontalWordRange(
      [
        [30, 110],
        [100, 98],
        [180, 110],
        [100, 124],
        [32, 111],
      ],
      wordRects,
      blockRect,
      'pen',
    );
    expect(circle).toBeNull();

    // 3. Diagonal highlighter sweep across two lines -> rejected (stays freehand).
    const diagonal = resolveHorizontalWordRange(
      [
        [24, 106],
        [95, 122],
        [180, 142],
      ],
      wordRects,
      blockRect,
      'highlighter',
    );
    expect(diagonal).toBeNull();

    // 4. Cross-paragraph stroke extending below blockRect -> rejected (stays freehand).
    const crossPara = resolveHorizontalWordRange(
      [
        [24, 140],
        [100, 150],
        [180, 185],
      ],
      wordRects,
      blockRect,
      'pen',
    );
    expect(crossPara).toBeNull();
  });
});
