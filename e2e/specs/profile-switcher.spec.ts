import { expect } from '@playwright/test';
import { test } from '../fixtures/test.ts';
import { selectors } from '../fixtures/selectors.ts';
import {
  expectContainedWithin,
  expectNoOverlap,
  expectStackedVertically,
  expectTouchTarget,
  expectVisible,
  expectWithinViewport,
} from '../layout/assertions.ts';

test.describe('profile switching', () => {
  test('a single profile offers no switcher on web', async ({ app }) => {
    await expect(selectors.newChatProfileSwitcher(app.page)).toHaveCount(0);
    await app.openDrawer();
    await expect(selectors.drawerProfileSwitcher(app.page)).toHaveCount(0);
  });

  test('the unified drawer omits the profile switcher and stacks search above the folder filter', async ({
    createApp,
  }) => {
    const app = await createApp({ additionalProfileNames: ['Studio'] });
    await app.openDrawer();
    const search = selectors.drawerSearch(app.page);
    const folder = selectors.drawerFolderFilter(app.page);
    await expect(selectors.drawerProfileSwitcher(app.page)).toHaveCount(0);
    await expectVisible(folder);
    await expectContainedWithin(folder, selectors.drawer(app.page));
    await expectTouchTarget(folder, 44);
    await expectStackedVertically([search, folder]);
    await expectNoOverlap(search, folder);
  });

  test('a new chat flips between two targets in one tap without crowding the workspace control', async ({
    createApp,
  }) => {
    const app = await createApp({ additionalProfileNames: ['Studio'], chatId: 'new' });
    const capsule = selectors.newChatProfileSwitcher(app.page);
    const workspace = selectors.newChatWorkspace(app.page);
    await expectVisible(capsule);
    await expectWithinViewport(capsule);
    await expectTouchTarget(capsule, 44);
    await expectNoOverlap(capsule, workspace);
    await expectNoOverlap(capsule, selectors.composer(app.page));
    await expect(selectors.localSetupGuide(app.page)).toHaveCount(0);
    await expect(capsule).toHaveAccessibleName(/^Where agents run, Harness, /);

    await capsule.click();
    await expect(capsule).toHaveAccessibleName(/^Where agents run, Studio, /);
  });

  test('a new chat opens the target picker sheet when three or more targets exist', async ({
    createApp,
  }) => {
    const app = await createApp({
      additionalProfileNames: ['Studio', 'Lab'],
      chatId: 'new',
    });
    const capsule = selectors.newChatProfileSwitcher(app.page);
    await expectVisible(capsule);
    await capsule.click();
    await expectVisible(selectors.profileOption(app.page, 'Harness'));
    await expectVisible(selectors.profileOption(app.page, 'Studio'));
    await expectVisible(selectors.profileOption(app.page, 'Lab'));
    await expectVisible(selectors.profileOption(app.page, 'Add bridge'));
  });
});
