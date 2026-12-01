import { expect, type Locator } from '@playwright/test';

import { selectors } from '../fixtures/selectors.ts';
import { test } from '../fixtures/test.ts';
import { E2E_THREADS } from '../harness/scenario.ts';
import { expectVisible } from '../layout/assertions.ts';
import { readRect } from '../layout/geometry.ts';

async function readSubstringRect(
  locator: Locator,
  needle: string,
): Promise<{ top: number; bottom: number }> {
  return locator.evaluate((element, search) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const value = node.textContent ?? '';
      const index = value.indexOf(search);
      if (index === -1) {
        continue;
      }
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + search.length);
      const rect = range.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    }
    throw new Error(`Text "${search}" not found inside preview element`);
  }, needle);
}

test.describe('reasoning sliding window', () => {
  test('collapsed streaming reasoning stays sticky to the end as new thoughts arrive', async ({
    createApp,
  }) => {
    const app = await createApp({ chatId: E2E_THREADS.layout });
    const card = selectors.reasoningCard(app.page);
    const viewport = selectors.reasoningPreviewViewport(app.page);
    const previewText = selectors.reasoningPreviewText(app.page);
    const detail = selectors.reasoningDetail(app.page);

    const earlyMarker = 'EARLY-START-TOKEN';
    const midMarker = 'MID-STREAM-TOKEN';
    const latestMarker = 'LATEST-TAIL-TOKEN';
    const finalMarker = 'FINAL-COLLAPSED-TOKEN';

    const earlyChunk = `${earlyMarker}: Inspecting the active chat transcript layout and checking how the collapsed reasoning card behaves while a thinking trace streams from the bridge. `;
    const midChunk =
      'Comparing the visible line window against incoming token deltas so we can confirm whether older lines scroll upward out of the clipped three-line viewport instead of staying frozen at the beginning. ' +
      `${midMarker}: verified mid-stream reasoning delta reached the bottom edge. `;
    const lateChunk =
      'Continuing to trace additional reasoning steps across bridge snapshots, reconciliation checkpoints, and markdown formatting rules to push the trace well past ten wrapped lines on both phone and tablet widths. ' +
      'Verifying that every new line stays anchored to the bottom of the preview window while the card height remains completely steady. ' +
      `${latestMarker}: newest thinking tokens remain pinned at the bottom of the sliding window. `;
    const finalChunk =
      'Double-checking collapse after expanding mid-stream so returning to the compact preview immediately follows the trailing tokens again. ' +
      `${finalMarker}: back on the live trailing edge.`;

    let midTextHeight = 0;

    await app.bridge.streamAssistantTurn({
      threadId: E2E_THREADS.layout,
      chunks: ['Finished reviewing the reasoning window behavior.'],
      toolSteps: [
        {
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: earlyChunk },
          },
        },
        {
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: midChunk },
          },
          whilePaused: async () => {
            await expectVisible(card);
            await expect(card).toContainText('Tap to show thinking');
            await expect(previewText).toContainText(midMarker);

            const [viewportRect, textRect, earlyRect, midRect] = await Promise.all([
              readRect(viewport),
              readRect(previewText),
              readSubstringRect(previewText, earlyMarker),
              readSubstringRect(previewText, midMarker),
            ]);
            midTextHeight = textRect.height;

            expect(Math.round(viewportRect.height)).toBe(51);
            expect(textRect.height).toBeGreaterThan(viewportRect.height + 10);
            expect(Math.abs(textRect.bottom - viewportRect.bottom)).toBeLessThanOrEqual(1.5);
            expect(earlyRect.bottom).toBeLessThanOrEqual(viewportRect.top + 1);
            expect(midRect.top).toBeGreaterThanOrEqual(viewportRect.top - 1);
            expect(midRect.bottom).toBeLessThanOrEqual(viewportRect.bottom + 1.5);
          },
        },
        {
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: lateChunk },
          },
          whilePaused: async () => {
            await expect(previewText).toContainText(latestMarker);

            const [viewportRect, textRect, earlyRect, midRect, latestRect] = await Promise.all([
              readRect(viewport),
              readRect(previewText),
              readSubstringRect(previewText, earlyMarker),
              readSubstringRect(previewText, midMarker),
              readSubstringRect(previewText, latestMarker),
            ]);

            expect(Math.round(viewportRect.height)).toBe(51);
            expect(textRect.height).toBeGreaterThan(midTextHeight + 10);
            expect(Math.abs(textRect.bottom - viewportRect.bottom)).toBeLessThanOrEqual(1.5);
            expect(earlyRect.bottom).toBeLessThanOrEqual(viewportRect.top + 1);
            expect(midRect.bottom).toBeLessThanOrEqual(viewportRect.top + 1);
            expect(latestRect.top).toBeGreaterThanOrEqual(viewportRect.top - 1);
            expect(latestRect.bottom).toBeLessThanOrEqual(viewportRect.bottom + 1.5);

            // Expand while streaming to confirm full trace is accessible, then collapse back.
            await card.click();
            await expectVisible(detail);
            await expect(card).toContainText('Tap to hide thinking');
            await expect(detail).toContainText(earlyMarker);
            await expect(detail).toContainText(latestMarker);

            await card.click();
            await expect(detail).toHaveCount(0);
            await expect(card).toContainText('Tap to show thinking');
          },
        },
        {
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: finalChunk },
          },
          whilePaused: async () => {
            await expect(previewText).toContainText(finalMarker);
            const [viewportRect, textRect, finalRect] = await Promise.all([
              readRect(viewport),
              readRect(previewText),
              readSubstringRect(previewText, finalMarker),
            ]);

            expect(Math.round(viewportRect.height)).toBe(51);
            expect(Math.abs(textRect.bottom - viewportRect.bottom)).toBeLessThanOrEqual(1.5);
            expect(finalRect.top).toBeGreaterThanOrEqual(viewportRect.top - 1);
            expect(finalRect.bottom).toBeLessThanOrEqual(viewportRect.bottom + 1.5);
          },
        },
      ],
    });

    // Once settled, the live preview collapses and the full trace remains expandable on tap.
    await expect(viewport).toHaveCount(0);
    await expect(card).not.toContainText('Tap to show thinking');
    await card.click();
    await expectVisible(detail);
    await expect(detail).toContainText(earlyMarker);
    await expect(detail).toContainText(finalMarker);
  });
});
