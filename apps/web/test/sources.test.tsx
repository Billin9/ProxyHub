import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../src/api/errors.ts';
import { formatLastSuccess } from '../src/lib/time.ts';
import { renderLoggedInApp } from './helpers.tsx';

type TestUser = Awaited<ReturnType<typeof renderLoggedInApp>>['user'];

const CLOCK_START = Date.parse('2026-12-17T02:00:00.000Z');

function rowOf(dialog: HTMLElement, sourceId: string): HTMLElement {
  const row = dialog.querySelector<HTMLElement>(`[data-source-id="${sourceId}"]`);
  if (!row) throw new Error(`找不到订阅源行 ${sourceId}`);
  return row;
}

async function openSources(user: TestUser) {
  const trigger = screen.getByRole('button', { name: /订阅源/ });
  await user.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: '订阅源' });
  await within(dialog).findByText('常用线路');
  return { trigger, dialog };
}

async function deleteSource(user: TestUser, dialog: HTMLElement, sourceId: string, name: string) {
  await user.click(within(rowOf(dialog, sourceId)).getByRole('button', { name: `删除 ${name}` }));
  await within(dialog).findByRole('heading', { name: '删除订阅源' });
  await user.click(within(dialog).getByRole('button', { name: '确认删除' }));
  await waitFor(() => expect(within(dialog).queryByText(name)).not.toBeInTheDocument());
}

describe('订阅源列表与拉取反馈', () => {
  it('逐源展示名称、节点数、域名、拉取结果和上次成功时间，并区分正在使用缓存与暂无可用缓存', async () => {
    let clock = CLOCK_START;
    const { api, user } = await renderLoggedInApp({
      now: () => clock,
      sources: { manualTasks: true },
    });
    const { dialog } = await openSources(user);

    expect(within(dialog).getByRole('heading', { name: '订阅源' })).toBeInTheDocument();
    expect(within(dialog).getByText('每天 03:00 自动更新')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /添加订阅/ })).toBeInTheDocument();
    for (const title of ['订阅信息', '同步状态', '操作']) {
      expect(within(dialog).getByText(title)).toBeInTheDocument();
    }

    const row1 = rowOf(dialog, 'src-1');
    expect(within(row1).getByText('常用线路')).toBeInTheDocument();
    expect(within(row1).getByText('132 个节点')).toBeInTheDocument();
    expect(within(row1).getByText('main.example.com')).toBeInTheDocument();
    expect(within(row1).getByText('已同步')).toBeInTheDocument();
    expect(within(row1).getByText(/上次成功/)).toBeInTheDocument();
    expect(within(row1).getByRole('button', { name: '立即更新 常用线路' })).toBeEnabled();
    expect(within(row1).getByRole('button', { name: '编辑 常用线路' })).toBeInTheDocument();
    expect(within(row1).getByRole('button', { name: '停用 常用线路' })).toBeInTheDocument();
    expect(within(row1).getByRole('button', { name: '删除 常用线路' })).toBeInTheDocument();

    const row3 = rowOf(dialog, 'src-3');
    expect(within(row3).getByText('旅行线路')).toBeInTheDocument();
    expect(within(row3).getByText('38 个节点')).toBeInTheDocument();
    expect(within(row3).getByText('travel.example.com')).toBeInTheDocument();
    expect(within(row3).getByText('拉取超时 · 正在使用缓存')).toBeInTheDocument();
    expect(row3.querySelector('.sync')).toHaveAttribute('data-state', 'stale');

    // 首次拉取失败且无缓存：新增来源仍保留，但明确提示暂无可用缓存
    await user.click(within(dialog).getByRole('button', { name: /添加订阅/ }));
    await user.type(within(dialog).getByLabelText('订阅名称'), '失效线路');
    await user.type(within(dialog).getByLabelText('订阅链接'), 'https://timeout.example.com/sub');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(await within(dialog).findByText('失效线路')).toBeInTheDocument();
    const failed = (await api.sources.list()).find((item) => item.name === '失效线路');
    expect(failed).toBeDefined();
    const failedRow = rowOf(dialog, failed!.id);
    expect(within(failedRow).getByText('暂无缓存')).toBeInTheDocument();
    expect(within(failedRow).getByText('拉取超时 · 暂无可用缓存')).toBeInTheDocument();
    expect(within(failedRow).getByText('暂无同步记录')).toBeInTheDocument();
    expect(failedRow.querySelector('.sync')).toHaveAttribute('data-state', 'empty');
    expect(failedRow.querySelector('.source-task')).toBeNull();
    expect(
      await screen.findByText(/已添加订阅源「失效线路」，但首次拉取失败，暂无可用缓存/),
    ).toBeInTheDocument();
  });

  it('仅修改名称保留来源身份、缓存、成功时间和原链接', async () => {
    const { api, user } = await renderLoggedInApp({ sources: { manualTasks: true } });
    const { dialog } = await openSources(user);
    const before = (await api.sources.list()).find((item) => item.id === 'src-1')!;

    await user.click(within(dialog).getByRole('button', { name: '编辑 常用线路' }));
    expect(within(dialog).getByRole('heading', { name: '编辑订阅' })).toBeInTheDocument();
    expect(within(dialog).getByLabelText('订阅名称')).toHaveValue('常用线路');
    expect(within(dialog).getByLabelText('订阅链接')).toHaveValue('https://main.example.com/sub');

    const nameInput = within(dialog).getByLabelText('订阅名称');
    await user.clear(nameInput);
    await user.type(nameInput, '主力线路');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));

    expect(await within(dialog).findByText('主力线路')).toBeInTheDocument();
    expect(await screen.findByText('已保存订阅源「主力线路」')).toBeInTheDocument();
    const after = (await api.sources.list()).find((item) => item.id === 'src-1')!;
    expect(after).toMatchObject({
      id: 'src-1',
      name: '主力线路',
      url: before.url,
      nodeCount: before.nodeCount,
      syncState: before.syncState,
      lastSuccessAt: before.lastSuccessAt,
      enabled: true,
    });
    const row = rowOf(dialog, 'src-1');
    expect(within(row).getByText('132 个节点')).toBeInTheDocument();
    expect(within(row).getByText('已同步')).toBeInTheDocument();
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: '编辑 主力线路' })).toHaveFocus(),
    );
  });
});

describe('编辑换链与影响确认', () => {
  it('换链失败时提示未切换并保留原链接、缓存与成功时间', async () => {
    const { api, user } = await renderLoggedInApp({ sources: { manualTasks: true } });
    const { dialog } = await openSources(user);
    const before = (await api.sources.list()).find((item) => item.id === 'src-1')!;

    await user.click(within(dialog).getByRole('button', { name: '编辑 常用线路' }));
    const urlInput = within(dialog).getByLabelText('订阅链接');
    await user.clear(urlInput);
    await user.type(urlInput, 'https://timeout.example.com/sub');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));

    expect(
      await within(dialog).findByText('新链接验证失败，未切换，已保留原链接和缓存：拉取超时'),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('heading', { name: '编辑订阅' })).toBeInTheDocument();
    await waitFor(() => expect(within(dialog).getByLabelText('订阅链接')).toHaveFocus());

    const after = (await api.sources.list()).find((item) => item.id === 'src-1')!;
    expect(after).toMatchObject({
      url: before.url,
      domain: before.domain,
      nodeCount: before.nodeCount,
      syncState: before.syncState,
      lastSuccessAt: before.lastSuccessAt,
    });

    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    const row = rowOf(dialog, 'src-1');
    expect(within(row).getByText('main.example.com')).toBeInTheDocument();
    expect(within(row).getByText('132 个节点')).toBeInTheDocument();
    expect(within(row).getByText('已同步')).toBeInTheDocument();
  });

  it('换链确认保存失败时提示未切换并保留原数据，取消后原链接不变', async () => {
    const { api, user } = await renderLoggedInApp({ sources: { manualTasks: true } });
    const { dialog } = await openSources(user);
    const before = (await api.sources.list()).find((item) => item.id === 'src-1')!;

    await user.click(within(dialog).getByRole('button', { name: '编辑 常用线路' }));
    const urlInput = within(dialog).getByLabelText('订阅链接');
    await user.clear(urlInput);
    await user.type(urlInput, 'https://new.example.com/sub');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    await within(dialog).findByRole('heading', { name: '切换订阅链接' });

    // 预览通过后保存阶段失败（例如写入失败）：不得切换链接或丢失缓存
    expect(api.sources.controls.setFetchFailure('src-1', '写入失败')).toBe(true);
    await user.click(within(dialog).getByRole('button', { name: '确认切换' }));
    expect(
      await within(dialog).findByText('换链失败，未切换，已保留原链接和缓存：写入失败'),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('heading', { name: '切换订阅链接' })).toBeInTheDocument();
    expect((await api.sources.list()).find((item) => item.id === 'src-1')).toEqual(before);

    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(within(dialog).getByRole('heading', { name: '编辑订阅' })).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    const row = rowOf(dialog, 'src-1');
    expect(within(row).getByText('main.example.com')).toBeInTheDocument();
    expect(within(row).getByText('132 个节点')).toBeInTheDocument();
    expect(within(row).getByText('已同步')).toBeInTheDocument();
  });

  it('换链前说明影响范围、失效数量与重新生成要求；取消不改变数据，确认后切换并保留原值', async () => {
    let clock = CLOCK_START;
    const { api, user } = await renderLoggedInApp({
      now: () => clock,
      sources: { manualTasks: true },
    });
    const { dialog } = await openSources(user);
    const before = (await api.sources.list()).find((item) => item.id === 'src-1')!;

    await user.click(within(dialog).getByRole('button', { name: '编辑 常用线路' }));
    const urlInput = within(dialog).getByLabelText('订阅链接');
    await user.clear(urlInput);
    await user.type(urlInput, 'https://new.example.com/sub');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));

    expect(
      await within(dialog).findByRole('heading', { name: '切换订阅链接' }),
    ).toBeInTheDocument();
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    expect(cancel).toHaveFocus();
    expect(within(dialog).getByText(/确定切换「常用线路」的订阅链接吗/)).toBeInTheDocument();
    expect(within(dialog).getByText('影响范围')).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        '切换「常用线路」的订阅链接将保存新清单（60 个节点，移除 72 个、新增 0 个），撤下已发布内容中受影响的 6 个节点；新清单验证失败时保留原链接与缓存。',
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('失效数量')).toBeInTheDocument();
    expect(
      within(dialog).getByText('2 个已发单节点链接（受影响已发布节点 6 个）'),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('重新生成')).toBeInTheDocument();
    expect(
      within(dialog).getByText('受影响的 2 个已发单节点链接将失效并需要重新生成。'),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '确认切换' })).toHaveAccessibleDescription(
      /确定切换「常用线路」的订阅链接吗/,
    );

    // 预览与取消不改变任何数据，返回表单并保留输入
    expect((await api.sources.list()).find((item) => item.id === 'src-1')).toEqual(before);
    await user.click(cancel);
    expect(within(dialog).getByRole('heading', { name: '编辑订阅' })).toBeInTheDocument();
    expect(within(dialog).getByLabelText('订阅链接')).toHaveValue('https://new.example.com/sub');
    expect((await api.sources.list()).find((item) => item.id === 'src-1')).toEqual(before);

    // 确认切换
    clock += 60_000;
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    await within(dialog).findByRole('heading', { name: '切换订阅链接' });
    await user.click(within(dialog).getByRole('button', { name: '确认切换' }));

    const row = rowOf(dialog, 'src-1');
    await waitFor(() => expect(within(row).getByText('new.example.com')).toBeInTheDocument());
    expect(within(row).getByText('60 个节点')).toBeInTheDocument();
    expect(within(row).getByText('已同步')).toBeInTheDocument();
    const after = (await api.sources.list()).find((item) => item.id === 'src-1')!;
    expect(after.url).toBe('https://new.example.com/sub');
    expect(after.nodeCount).toBe(60);
    expect(after.lastSuccessAt).not.toBe(before.lastSuccessAt);
    expect(
      await screen.findByText('已切换「常用线路」的订阅链接并保存新清单（60 个节点），已撤销 2 个受影响的单节点链接'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: '编辑 常用线路' })).toHaveFocus(),
    );
  });
});

describe('停用、启用与删除', () => {
  it('停用前确认影响范围、失效数量与重新生成要求；取消不变，确认后保留缓存并停止更新', async () => {
    const { api, user } = await renderLoggedInApp({ sources: { manualTasks: true } });
    const { dialog } = await openSources(user);
    const before = (await api.sources.list()).find((item) => item.id === 'src-1')!;

    await user.click(within(dialog).getByRole('button', { name: '停用 常用线路' }));
    expect(await within(dialog).findByRole('heading', { name: '停用订阅源' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '取消' })).toHaveFocus();
    expect(within(dialog).getByText(/确定停用「常用线路」吗/)).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        '停用「常用线路」后将停止该来源的检测和分发，撤下相关发布内容（当前已发布该来源 6 个节点），保留 132 个缓存节点；其他来源不受影响。',
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText('2 个已发单节点链接（受影响已发布节点 6 个）'),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText('受影响的 2 个已发单节点链接将失效；重新启用并复测通过后需要重新生成。'),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '确认停用' })).toHaveAccessibleDescription(
      /确定停用「常用线路」吗/,
    );

    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect((await api.sources.list()).find((item) => item.id === 'src-1')).toEqual(before);
    expect(within(dialog).getByRole('button', { name: '停用 常用线路' })).toHaveFocus();

    await user.click(within(dialog).getByRole('button', { name: '停用 常用线路' }));
    await within(dialog).findByRole('heading', { name: '停用订阅源' });
    await user.click(within(dialog).getByRole('button', { name: '确认停用' }));

    const row = rowOf(dialog, 'src-1');
    await waitFor(() => expect(within(row).getByText('已停用')).toBeInTheDocument());
    expect(within(row).getByRole('button', { name: '启用 常用线路' })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: '立即更新 常用线路' })).toBeDisabled();
    expect(within(row).getByText('132 个节点')).toBeInTheDocument();
    expect(within(row).getByText('已同步')).toBeInTheDocument();
    expect(within(row).getByText(/上次成功/)).toBeInTheDocument();
    const disabled = (await api.sources.list()).find((item) => item.id === 'src-1')!;
    expect(disabled.enabled).toBe(false);
    expect(disabled.nodeCount).toBe(132);
    expect(
      await screen.findByText('已停用订阅源「常用线路」，保留 132 个缓存节点；2 个已发单节点链接已失效，需要重新生成'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: '启用 常用线路' })).toHaveFocus(),
    );
  });

  it('重新启用先复测并展示任务进度，完成后恢复更新操作', async () => {
    const { api, user } = await renderLoggedInApp({ sources: { manualTasks: true } });
    const { dialog } = await openSources(user);

    await user.click(within(dialog).getByRole('button', { name: '停用 常用线路' }));
    await within(dialog).findByRole('heading', { name: '停用订阅源' });
    await user.click(within(dialog).getByRole('button', { name: '确认停用' }));
    await waitFor(() => expect(within(rowOf(dialog, 'src-1')).getByText('已停用')).toBeInTheDocument());

    await user.click(within(dialog).getByRole('button', { name: '启用 常用线路' }));
    expect(
      await screen.findByText('已启用订阅源「常用线路」，将先复测，通过后再分发；缓存保留 132 个节点'),
    ).toBeInTheDocument();
    const row = rowOf(dialog, 'src-1');
    await waitFor(() => expect(within(row).getByText('等待')).toBeInTheDocument());
    expect(within(row).getByRole('button', { name: '正在更新 常用线路' })).toBeDisabled();
    expect(within(row).queryByText('已停用')).not.toBeInTheDocument();
    expect((await api.sources.list()).find((item) => item.id === 'src-1')?.enabled).toBe(true);

    expect(api.sources.controls.advanceTask('src-1')).toBe(true);
    await waitFor(() => expect(within(row).getByText('检测中')).toBeInTheDocument());
    expect(api.sources.controls.advanceTask('src-1')).toBe(true);
    await waitFor(() => expect(within(row).getByText('完成')).toBeInTheDocument());
    expect(within(row).getByText('复测完成，通过后再分发该来源（132 个节点）。')).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: '立即更新 常用线路' })).toBeEnabled();
  });

  it('删除确认说明影响范围与重新生成要求；取消不变，删除最后一源后首页不再显示旧节点', async () => {
    const { api, user } = await renderLoggedInApp({ sources: { manualTasks: true } });
    const { trigger, dialog } = await openSources(user);
    const before = (await api.sources.list()).find((item) => item.id === 'src-3')!;

    await user.click(within(dialog).getByRole('button', { name: '删除 旅行线路' }));
    expect(await within(dialog).findByRole('heading', { name: '删除订阅源' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '取消' })).toHaveFocus();
    expect(within(dialog).getByText(/确定删除「旅行线路」吗/)).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        '删除「旅行线路」将清除该来源的 38 个本地缓存节点并撤下相关发布内容（当前已发布 3 个节点）；其他来源不受影响。',
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('1 个已发单节点链接（受影响已发布节点 3 个）')).toBeInTheDocument();
    expect(
      within(dialog).getByText('受影响的 1 个已发单节点链接将失效；该来源重新添加并入选后需要重新生成。'),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '确认删除' })).toHaveAccessibleDescription(
      /确定删除「旅行线路」吗/,
    );

    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect((await api.sources.list()).find((item) => item.id === 'src-3')).toEqual(before);
    expect(within(dialog).getByRole('button', { name: '删除 旅行线路' })).toHaveFocus();

    await deleteSource(user, dialog, 'src-3', '旅行线路');
    expect(await screen.findByText('已删除订阅源「旅行线路」')).toBeInTheDocument();
    expect(
      screen.getByTestId('app-shell').querySelector('button[aria-label^="订阅源"]')?.getAttribute('aria-label'),
    ).toBe('订阅源 2 个');

    await deleteSource(user, dialog, 'src-2', '备用线路');
    await deleteSource(user, dialog, 'src-1', '常用线路');
    expect(
      await within(dialog).findByText('还没有订阅源，点击右上角添加订阅。'),
    ).toBeInTheDocument();
    expect(await api.sources.list()).toHaveLength(0);
    expect(
      screen.getByTestId('app-shell').querySelector('button[aria-label^="订阅源"]')?.getAttribute('aria-label'),
    ).toBe('订阅源 0 个');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(
      await screen.findByRole('heading', { name: '还没有订阅源' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('东京 01')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '复制 Clash Provider' })).not.toBeInTheDocument();
  });
});

describe('单源更新任务与进度', () => {
  it('立即更新只提交该源并防重复；关闭重开后恢复同一任务，成功后隐藏任务栏', async () => {
    let clock = CLOCK_START;
    const { api, user } = await renderLoggedInApp({
      now: () => clock,
      sources: { manualTasks: true },
    });
    const { dialog } = await openSources(user);
    const before1 = (await api.sources.list()).find((item) => item.id === 'src-1')!;
    const before2 = (await api.sources.list()).find((item) => item.id === 'src-2')!;

    const updateButton = within(rowOf(dialog, 'src-1')).getByRole('button', {
      name: '立即更新 常用线路',
    });
    await user.click(updateButton);

    const row1 = rowOf(dialog, 'src-1');
    expect(within(row1).getByRole('button', { name: '正在更新 常用线路' })).toBeDisabled();
    const progress = within(row1).getByRole('status', { name: '常用线路更新进度' });
    expect(progress).toHaveAttribute('data-status', 'queued');
    expect(progress).toHaveAttribute('aria-atomic', 'true');
    expect(progress).not.toHaveAttribute('data-merged');
    expect(progress).not.toHaveAttribute('data-outcome');
    expect(within(row1).getByText('更新中…')).toBeInTheDocument();
    expect(within(row1).getByText('等待')).toBeInTheDocument();
    expect(within(row1).getByText('已提交单源更新，等待执行。')).toBeInTheDocument();
    expect(within(row1).queryByText('检测中')).not.toBeInTheDocument();

    // 仅提交该源
    expect(api.sources.controls.getUpdateRequests()).toEqual([
      { sourceId: 'src-1', taskId: 'task-1', deduplicated: false },
    ]);
    const row2 = rowOf(dialog, 'src-2');
    expect(within(row2).getByRole('button', { name: '立即更新 备用线路' })).toBeEnabled();
    expect(row2.querySelector('.source-task')).toBeNull();

    // 更新期间防重复：界面按钮禁用，接口层同一来源重复提交返回同一任务
    await user.click(within(row1).getByRole('button', { name: '正在更新 常用线路' }));
    expect(api.sources.controls.getUpdateRequests()).toHaveLength(1);
    const duplicate = await api.sources.requestUpdate('src-1');
    expect(duplicate.id).toBe('task-1');
    expect(api.sources.controls.getUpdateRequests()).toHaveLength(2);
    expect(api.sources.controls.getUpdateRequests()[1]).toMatchObject({
      sourceId: 'src-1',
      taskId: 'task-1',
      deduplicated: true,
    });

    // 关闭并重新打开弹窗：仍显示同一任务的进度
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /订阅源/ }));
    const reopened = await screen.findByRole('dialog', { name: '订阅源' });
    const reopenedRow = rowOf(reopened, 'src-1');
    await waitFor(() =>
      expect(within(reopenedRow).getByText('已提交单源更新，等待执行。')).toBeInTheDocument(),
    );
    expect(within(reopenedRow).getByRole('button', { name: '正在更新 常用线路' })).toBeDisabled();
    expect(within(reopenedRow).getByText('更新中…')).toBeInTheDocument();

    // 等待 → 检测中 → 完成
    clock += 60_000;
    expect(api.sources.controls.advanceTask('src-1')).toBe(true);
    await waitFor(() => expect(within(reopenedRow).getByText('检测中')).toBeInTheDocument());
    const reopenedProgress = within(reopenedRow).getByRole('status', { name: '常用线路更新进度' });
    expect(reopenedProgress).toHaveAttribute('data-status', 'running');
    expect(reopenedProgress).not.toHaveAttribute('data-outcome');
    expect(within(reopenedRow).getByText('正在检测该来源节点…')).toBeInTheDocument();
    expect(api.sources.controls.advanceTask('src-1')).toBe(true);
    await waitFor(() => expect(reopenedRow.querySelector('.source-task')).toBeNull());
    const sync = within(reopenedRow).getByRole('status', { name: '常用线路同步状态' });
    expect(within(sync).getByText('已同步')).toBeInTheDocument();
    expect(within(sync).getByText(formatLastSuccess('2026-12-17T02:01:00.000Z'))).toBeInTheDocument();
    expect(within(reopenedRow).getByText('132 个节点')).toBeInTheDocument();
    expect(within(reopenedRow).getByRole('button', { name: '立即更新 常用线路' })).toBeEnabled();

    const after1 = (await api.sources.list()).find((item) => item.id === 'src-1')!;
    expect(after1.lastSuccessAt).not.toBe(before1.lastSuccessAt);
    expect(after1.lastSuccessAt).toBe('2026-12-17T02:01:00.000Z');
    const after2 = (await api.sources.list()).find((item) => item.id === 'src-2')!;
    expect(after2.lastSuccessAt).toBe(before2.lastSuccessAt);
    expect(after2.updateTask).toBeNull();
  });

  it('更新失败时保留缓存并显示正在使用缓存；暂无可用缓存时明确提示', async () => {
    let clock = CLOCK_START;
    const { api, user } = await renderLoggedInApp({
      now: () => clock,
      sources: { manualTasks: true },
    });
    const { dialog } = await openSources(user);
    const before1 = (await api.sources.list()).find((item) => item.id === 'src-1')!;
    const before3 = (await api.sources.list()).find((item) => item.id === 'src-3')!;

    // 原本已同步的来源在链接失效后更新失败：保留缓存、成功时间不变，继续用缓存复测
    expect(api.sources.controls.setFetchFailure('src-1', '拉取超时')).toBe(true);
    await user.click(within(rowOf(dialog, 'src-1')).getByRole('button', { name: '立即更新 常用线路' }));
    expect(api.sources.controls.advanceTask('src-1')).toBe(true);
    expect(api.sources.controls.advanceTask('src-1')).toBe(true);
    const row1 = rowOf(dialog, 'src-1');
    const cachedSync = within(row1).getByRole('status', { name: '常用线路同步状态' });
    expect(await within(cachedSync).findByText('拉取超时 · 正在使用缓存')).toBeInTheDocument();
    expect(within(cachedSync).getByText(formatLastSuccess(before1.lastSuccessAt))).toBeInTheDocument();
    expect(within(row1).getByText('132 个节点')).toBeInTheDocument();
    expect(row1.querySelector('.source-task')).toBeNull();
    const failed1 = (await api.sources.list()).find((item) => item.id === 'src-1')!;
    expect(failed1.nodeCount).toBe(132);
    expect(failed1.syncState).toBe('failed_using_cache');
    expect(failed1.lastSuccessAt).toBe(before1.lastSuccessAt);

    await user.click(within(rowOf(dialog, 'src-3')).getByRole('button', { name: '立即更新 旅行线路' }));
    expect(api.sources.controls.advanceTask('src-3')).toBe(true);
    expect(api.sources.controls.advanceTask('src-3')).toBe(true);
    const row3 = rowOf(dialog, 'src-3');
    await waitFor(() => expect(row3.querySelector('.source-task')).toBeNull());
    expect(within(row3).getByText('拉取超时 · 正在使用缓存')).toBeInTheDocument();
    const failed3 = (await api.sources.list()).find((item) => item.id === 'src-3')!;
    expect(failed3.nodeCount).toBe(38);
    expect(failed3.lastSuccessAt).toBe(before3.lastSuccessAt);

    // 首次失败无缓存的来源更新失败：暂无可用缓存
    await api.sources.create({ name: '无效线路', url: 'https://empty.example.com/sub' });
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: /订阅源/ }));
    const reopened = await screen.findByRole('dialog', { name: '订阅源' });
    const noCache = (await api.sources.list()).find((item) => item.name === '无效线路')!;
    const noCacheRow = rowOf(reopened, noCache.id);
    expect(within(noCacheRow).getByText('暂无缓存')).toBeInTheDocument();
    expect(within(noCacheRow).getByText('返回空列表 · 暂无可用缓存')).toBeInTheDocument();
    await user.click(within(noCacheRow).getByRole('button', { name: '立即更新 无效线路' }));
    expect(api.sources.controls.advanceTask(noCache.id)).toBe(true);
    expect(api.sources.controls.advanceTask(noCache.id)).toBe(true);
    await waitFor(() => expect(noCacheRow.querySelector('.source-task')).toBeNull());
    const noCacheSync = within(noCacheRow).getByRole('status', { name: '无效线路同步状态' });
    expect(within(noCacheSync).getByText('返回空列表 · 暂无可用缓存')).toBeInTheDocument();
    expect(within(noCacheSync).getByText('暂无同步记录')).toBeInTheDocument();
    expect(within(noCacheRow).getByText('暂无缓存')).toBeInTheDocument();
    const noCacheAfter = (await api.sources.list()).find((item) => item.name === '无效线路')!;
    expect(noCacheAfter.nodeCount).toBeNull();
    expect(noCacheAfter.syncState).toBe('failed_no_cache');
  });

  it.each([
    ['failed_using_cache', '拉取失败，正在使用缓存复测（132 个节点）：拉取超时'],
    ['failed_no_cache', '拉取失败，暂无可用缓存，已跳过该来源：拉取超时'],
    ['stopped', '任务已中断：服务停止。'],
    ['reprobed', '已重新检测该来源节点。'],
  ] as const)('当前同步状态为已同步时，保留 %s 的原始任务说明', async (outcome, message) => {
    const { api, user } = await renderLoggedInApp({ sources: { manualTasks: true } });
    const sources = await api.sources.list();
    const source = sources.find((item) => item.id === 'src-1')!;
    const task = await api.sources.requestUpdate(source.id);
    vi.spyOn(api.sources, 'list').mockResolvedValue(
      sources.map((item) => item.id === source.id ? {
        ...item,
        updateTask: { ...task, status: 'completed', outcome, message, finishedAt: task.requestedAt },
      } : item),
    );

    const { dialog } = await openSources(user);
    const row = rowOf(dialog, source.id);
    const progress = within(row).getByRole('status', { name: '常用线路更新进度' });
    expect(within(row).getByText('已同步')).toBeInTheDocument();
    expect(within(progress).getByText('完成')).toBeInTheDocument();
    expect(within(progress).getByText(message)).toBeInTheDocument();
    expect(progress).toHaveAttribute('data-status', 'completed');
    expect(progress).toHaveAttribute('data-outcome', outcome);
  });

  it('排队中的单源任务被全量任务覆盖时显示「已并入全量检测」并按全量范围继续', async () => {
    const { api, user } = await renderLoggedInApp({ sources: { manualTasks: true } });
    const { dialog } = await openSources(user);
    await user.click(within(rowOf(dialog, 'src-2')).getByRole('button', { name: '立即更新 备用线路' }));
    const row = rowOf(dialog, 'src-2');
    expect(within(row).getByText('等待')).toBeInTheDocument();

    expect(api.sources.controls.mergeIntoFull('src-2')).toBe(true);
    await waitFor(() =>
      expect(within(row).getByText('已并入全量检测')).toBeInTheDocument(),
    );
    expect(within(row).getByText('按全量检测范围执行')).toBeInTheDocument();
    expect(within(row).queryByText('等待')).not.toBeInTheDocument();
    expect(row.querySelector('.source-task')).toHaveAttribute('data-merged', 'true');

    expect(api.sources.controls.advanceTask('src-2')).toBe(true);
    await waitFor(() => expect(within(row).getByText('检测中')).toBeInTheDocument());
    expect(api.sources.controls.advanceTask('src-2')).toBe(true);
    await waitFor(() => expect(within(row).getByText('完成')).toBeInTheDocument());
    const progress = within(row).getByRole('status', { name: '备用线路更新进度' });
    expect(progress).toHaveAttribute('data-status', 'completed');
    expect(progress).toHaveAttribute('data-merged', 'true');
    expect(progress).toHaveAttribute('data-outcome', 'updated');
    expect(within(progress).getByText('按全量检测范围执行')).toBeInTheDocument();
    expect(within(row).getByText('更新完成，已保存 76 个节点并重新检测。')).toBeInTheDocument();
    const task = (await api.sources.list()).find((item) => item.id === 'src-2')?.updateTask;
    expect(task).toMatchObject({
      status: 'completed',
      mergedIntoFull: true,
      scope: 'full',
      outcome: 'updated',
    });
  });

  it('列表加载失败时显示下一步重试入口，重试成功后恢复列表', async () => {
    const { api, user } = await renderLoggedInApp({ sources: { manualTasks: true } });
    const listSpy = vi.spyOn(api.sources, 'list');
    listSpy.mockRejectedValueOnce(
      new ApiRequestError('INTERNAL_ERROR', '服务暂不可用，请稍后重试', { status: 500 }),
    );
    await user.click(screen.getByRole('button', { name: /订阅源/ }));
    const dialog = await screen.findByRole('dialog', { name: '订阅源' });
    expect(
      await within(dialog).findByText('无法加载订阅源：服务暂不可用，请稍后重试'),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '重试' }));
    expect(await within(dialog).findByText('常用线路')).toBeInTheDocument();
    expect(within(dialog).getAllByRole('button', { name: /立即更新/ })).toHaveLength(3);
  });

  it('更新或影响预览接口失败时保留原状态并提示重试下一步', async () => {
    const { api, user } = await renderLoggedInApp({ sources: { manualTasks: true } });
    const { dialog } = await openSources(user);
    const requestSpy = vi
      .spyOn(api.sources, 'requestUpdate')
      .mockRejectedValueOnce(new ApiRequestError('INTERNAL_ERROR', '服务暂不可用，请稍后重试', { status: 500 }));

    const row = rowOf(dialog, 'src-1');
    await user.click(within(row).getByRole('button', { name: '立即更新 常用线路' }));
    expect(await screen.findByText('服务暂不可用，请稍后重试')).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: '立即更新 常用线路' })).toBeEnabled();
    expect(row.querySelector('.source-task')).toBeNull();
    requestSpy.mockRestore();

    // 重试成功提交
    await user.click(within(row).getByRole('button', { name: '立即更新 常用线路' }));
    await waitFor(() => expect(within(row).getByText('等待')).toBeInTheDocument());

    const previewSpy = vi
      .spyOn(api.sources, 'previewImpact')
      .mockRejectedValueOnce(new ApiRequestError('INTERNAL_ERROR', '服务暂不可用，请稍后重试', { status: 500 }));
    await user.click(within(rowOf(dialog, 'src-2')).getByRole('button', { name: '停用 备用线路' }));
    await waitFor(() =>
      expect(screen.getAllByText('服务暂不可用，请稍后重试').length).toBeGreaterThan(0),
    );
    expect(within(dialog).getByRole('heading', { name: '订阅源' })).toBeInTheDocument();
    expect((await api.sources.list()).find((item) => item.id === 'src-2')?.enabled).toBe(true);
    previewSpy.mockRestore();

    // 重试后正常进入影响确认
    await user.click(within(rowOf(dialog, 'src-2')).getByRole('button', { name: '停用 备用线路' }));
    expect(await within(dialog).findByRole('heading', { name: '停用订阅源' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '取消' })).toHaveFocus();
  });
});

describe('键盘与焦点', () => {
  it('Esc 逐层关闭：表单/确认返回列表并恢复行内焦点，列表再按 Esc 关闭弹窗返回页头入口', async () => {
    const { user } = await renderLoggedInApp({ sources: { manualTasks: true } });
    const { trigger, dialog } = await openSources(user);

    await user.click(within(dialog).getByRole('button', { name: '编辑 常用线路' }));
    expect(within(dialog).getByRole('heading', { name: '编辑订阅' })).toBeInTheDocument();
    expect(within(dialog).getByLabelText('订阅名称')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(await within(dialog).findByRole('heading', { name: '订阅源' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '编辑 常用线路' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // 确认视图按 Esc 返回列表，不改变数据
    await user.click(trigger);
    const reopened = await screen.findByRole('dialog', { name: '订阅源' });
    await within(reopened).findByText('常用线路');
    await user.click(within(reopened).getByRole('button', { name: '删除 备用线路' }));
    expect(await within(reopened).findByRole('heading', { name: '删除订阅源' })).toBeInTheDocument();
    expect(within(reopened).getByRole('button', { name: '取消' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(await within(reopened).findByRole('heading', { name: '订阅源' })).toBeInTheDocument();
    expect(within(reopened).getByText('备用线路')).toBeInTheDocument();
    expect(within(reopened).getByRole('button', { name: '删除 备用线路' })).toHaveFocus();
  });
});
