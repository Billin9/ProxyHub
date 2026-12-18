import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../src/api/errors.ts';
import type {
  ConfigSubscription,
  ConfigSubscriptionInput,
  SubscriptionsApi,
} from '../src/regions/subscriptions/api.ts';
import { renderLoggedInApp, stubClipboard, stubExecCommand } from './helpers.tsx';

let seedCounter = 0;

function storedClashDaily() {
  return { kind: 'stored', templateVersionId: 'tpl-clash-daily' } as const;
}

async function seedSubscription(
  api: { subscriptions: SubscriptionsApi },
  overrides: Partial<ConfigSubscriptionInput> = {},
): Promise<ConfigSubscription> {
  seedCounter += 1;
  return api.subscriptions.create(
    {
      name: '日常精简版',
      client: 'clash',
      template: storedClashDaily(),
      targetId: '主力线路',
      limit: 5,
      ...overrides,
    },
    `seed-sub-${seedCounter}`,
  );
}

async function openSubscriptions(
  user: Awaited<ReturnType<typeof renderLoggedInApp>>['user'],
  expectedHeading: 'list' | 'form',
) {
  await user.click(screen.getByRole('button', { name: /配置订阅/ }));
  const dialog = await screen.findByRole('dialog', { name: /配置订阅/ });
  if (expectedHeading === 'form') {
    expect(
      await within(dialog).findByRole('heading', { name: '新建配置订阅' }),
    ).toBeInTheDocument();
  } else {
    await within(dialog).findByRole('heading', { name: /配置订阅/ });
    expect(within(dialog).queryByRole('heading', { name: '新建配置订阅' })).not.toBeInTheDocument();
  }
  return dialog;
}

async function fillValidForm(
  user: Awaited<ReturnType<typeof renderLoggedInApp>>['user'],
  dialog: HTMLElement,
  name = '测试订阅',
) {
  await user.type(within(dialog).getByLabelText('订阅名称'), name);
  const group = await within(dialog).findByRole('radiogroup', { name: '替换项' });
  const radios = within(group).getAllByRole('radio') as HTMLInputElement[];
  if (!radios.some((radio) => radio.checked)) {
    await user.click(radios[0]!);
  }
}

describe('配置订阅 · 新建表单与模板预览', () => {
  it('当前客户端无已保存模板时只提供上传，保存校验聚焦上传控件', async () => {
    const { api, user } = await renderLoggedInApp({
      subscriptions: { startWithoutTemplates: true },
    });
    const dialog = await openSubscriptions(user, 'form');
    const form = within(dialog);
    const upload = await form.findByLabelText('上传模板文件');
    const save = form.getByRole('button', { name: '保存并复制链接' });
    expect(form.queryByText('更换文件')).not.toBeInTheDocument();
    expect(form.queryByLabelText('选择模板文件')).not.toBeInTheDocument();
    expect(form.queryByRole('alert')).not.toBeInTheDocument();
    expect(upload).toHaveAccessibleDescription('暂无已保存模板，请上传模板文件');

    await user.type(form.getByLabelText('订阅名称'), '首份模板');
    await user.click(save);
    expect(form.getByRole('alert')).toHaveTextContent('请先上传有效的模板文件');
    expect(upload).toHaveAccessibleDescription('请先上传有效的模板文件');
    expect(upload).toHaveFocus();
    expect(await api.subscriptions.list()).toEqual([]);

    await user.upload(upload, new File(['mode: rule'], '无效.yaml'));
    await form.findByText(/模板中没有可替换的地址/);
    await user.click(save);
    expect(upload).toHaveFocus();

    const template = 'proxy-providers:\n  main:\n    type: http\n    url: https://subs.proxyhub-fixture.invalid/fixture.yaml\n';
    await user.upload(upload, new File([template], '首份.yaml'));
    expect(await form.findByRole('radio', { name: /main/ })).toBeChecked();
    expect(form.getByText('首份.yaml', { selector: 'strong' })).toBeInTheDocument();
    expect(form.queryByText('暂无已保存模板，请上传模板文件')).not.toBeInTheDocument();
    expect(form.queryByLabelText('选择模板文件')).not.toBeInTheDocument();
    expect(form.queryByRole('alert')).not.toBeInTheDocument();

    await user.click(save);
    expect(await form.findByText('Clash · 首份.yaml · main')).toBeInTheDocument();
    await user.click(form.getByRole('button', { name: /新建订阅/ }));
    expect(await form.findByLabelText('选择模板文件')).toHaveDisplayValue('首份.yaml');
    await user.click(form.getByRole('radio', { name: 'Quantumult X' }));
    expect(form.queryByLabelText('选择模板文件')).not.toBeInTheDocument();
    expect(form.getByText('暂无已保存模板，请上传模板文件')).toBeInTheDocument();
  });

  it('多来源须单选、单来源自动选；展示 Clash 集合名/QX 标签行号、脱敏预览与提示，且无 path 提示', async () => {
    const { api, user } = await renderLoggedInApp();
    const dialog = await openSubscriptions(user, 'form');
    const nameInput = within(dialog).getByLabelText('订阅名称');
    expect(nameInput).toHaveFocus();

    // Clash 日常使用.yaml 有两个 HTTP 集合：不自动选中，只能单选
    const clashGroup = await within(dialog).findByRole('radiogroup', { name: '替换项' });
    const clashRadios = within(clashGroup).getAllByRole('radio') as HTMLInputElement[];
    expect(clashRadios.map((radio) => radio.value)).toEqual(['主力线路', '备用线路']);
    expect(clashRadios.every((radio) => !radio.checked)).toBe(true);
    expect(within(dialog).getByText(/请单选一项替换/)).toBeInTheDocument();
    expect(within(dialog).getByText(/共 3 个远程来源，保留 2 个/)).toBeInTheDocument();
    expect(within(dialog).getAllByText('subs.example.com/***').length).toBeGreaterThan(0);
    expect(within(dialog).getByText('脱敏预览')).toBeInTheDocument();

    await user.type(nameInput, '日常订阅');
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(within(dialog).getByText('请选择要替换的项')).toBeInTheDocument();
    expect(await api.subscriptions.list()).toHaveLength(0);

    await user.click(within(clashGroup).getByRole('radio', { name: /主力线路/ }));
    expect(within(clashGroup).getByRole('radio', { name: /主力线路/ })).toBeChecked();
    expect(within(clashGroup).getByRole('radio', { name: /备用线路/ })).not.toBeChecked();
    expect(within(dialog).getByText(/仅替换「/)).toHaveTextContent('主力线路');

    // 提示备用源、备份与重新导入影响；隐藏完整地址/凭据；不出现 path 检测或提示
    const content = dialog.textContent ?? '';
    expect(content).toContain('备用源');
    expect(content).toContain('导入前请先备份');
    expect(content).toContain('重新导入');
    expect(content).not.toContain('token=');
    expect(content).not.toContain('fixture-main');
    expect(content).not.toContain('https://');
    expect(content).not.toMatch(/path|路径/i);

    // Clash 单目标模板自动选中
    await user.selectOptions(within(dialog).getByLabelText('选择模板文件'), 'tpl-clash-travel');
    expect(within(dialog).getByRole('radio', { name: /出差线路/ })).toBeChecked();
    expect(within(dialog).getByText(/仅有一个可替换来源，已自动选中/)).toBeInTheDocument();
    expect(within(dialog).getByText(/共 1 个远程来源，保留 0 个/)).toBeInTheDocument();
    expect(within(dialog).getAllByText('travel.example.com/***').length).toBeGreaterThan(0);

    // 切换 QX：多来源按标签与行号区分，同域名也可区分
    await user.click(within(dialog).getByRole('radio', { name: 'Quantumult X' }));
    const qxGroup = await within(dialog).findByRole('radiogroup', { name: '替换项' });
    const qxRadios = within(qxGroup).getAllByRole('radio') as HTMLInputElement[];
    expect(qxRadios).toHaveLength(4);
    expect(qxRadios.every((radio) => !radio.checked)).toBe(true);
    for (const label of [
      '主力线路 · 第 11 行',
      '（无标签） · 第 12 行',
      '主力线路 · 第 13 行',
      '备用线路 · 第 14 行',
    ]) {
      expect(within(qxGroup).getByText(label)).toBeInTheDocument();
    }
    expect(within(dialog).getByText(/共 5 个远程来源，保留 4 个/)).toBeInTheDocument();
    expect(within(dialog).getAllByText('subs.example.com/***').length).toBe(4);
    expect(within(dialog).getByText(/QX 使用新模板时可能需要手动重新下载配置/)).toBeInTheDocument();

    // 只能单选一项
    await user.click(within(qxGroup).getByRole('radio', { name: /无标签/ }));
    await user.click(within(qxGroup).getByRole('radio', { name: /第 13 行/ }));
    expect(within(qxGroup).getByRole('radio', { name: /第 13 行/ })).toBeChecked();
    expect(within(qxGroup).getByRole('radio', { name: /无标签/ })).not.toBeChecked();
    expect(within(dialog).getByText(/仅替换「/)).toHaveTextContent('主力线路 · 第 13 行');

    // QX 单目标模板自动选中
    await user.selectOptions(within(dialog).getByLabelText('选择模板文件'), 'tpl-qx-travel');
    expect(within(dialog).getByRole('radio', { name: /出差线路 · 第 11 行/ })).toBeChecked();
    expect(within(dialog).getByText(/仅有一个可替换来源，已自动选中/)).toBeInTheDocument();
    expect(within(dialog).getAllByText('travel.example.com/***').length).toBeGreaterThan(0);

    const finalText = dialog.textContent ?? '';
    expect(finalText).not.toContain('fixture-');
    expect(finalText).not.toMatch(/path|路径/i);
  });

  it('上传新模板仅作用于新订阅并复用最近模板选择；无效模板阻止保存且不访问外部资源', async () => {
    const { api, user } = await renderLoggedInApp();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const existing = await seedSubscription(api, { name: '原有订阅', limit: 5 });
    const dialog = await openSubscriptions(user, 'list');
    await within(dialog).findByText('原有订阅');
    await user.click(within(dialog).getByRole('button', { name: /新建订阅/ }));
    expect(await within(dialog).findByRole('heading', { name: '新建配置订阅' })).toBeInTheDocument();

    const uploadInput = within(dialog).getByLabelText('上传模板文件') as HTMLInputElement;
    const validTemplate = `mixed-port: 7890
mode: rule
proxy-providers:
  新线路A:
    type: http
    url: "https://new.example.com/a.yaml?token=secret-a"
    interval: 3600
  新线路B:
    type: http
    url: "https://backup2.example.com/b.yaml?token=secret-b"
    interval: 86400
  本地文件:
    type: file
    path: ./local.yaml
rules:
  - MATCH,PROXY
`;
    await user.upload(
      uploadInput,
      new File([validTemplate], '自定义.yaml', { type: 'text/yaml' }),
    );

    expect(await within(dialog).findByText('自定义.yaml', { selector: 'strong' })).toBeInTheDocument();
    expect(within(dialog).getByLabelText('选择模板文件')).toHaveDisplayValue('当前上传：自定义.yaml');
    const uploadedGroup = await within(dialog).findByRole('radiogroup', { name: '替换项' });
    expect(within(uploadedGroup).getByText('新线路A')).toBeInTheDocument();
    expect(within(uploadedGroup).getByText('新线路B')).toBeInTheDocument();
    expect(within(uploadedGroup).getAllByText('new.example.com/***')).toHaveLength(1);
    expect(within(uploadedGroup).getAllByText('backup2.example.com/***')).toHaveLength(1);
    expect(within(dialog).getByText('本次上传 · 仅用于当前新订阅')).toBeInTheDocument();
    expect(within(dialog).getByText(/共 3 个远程来源，保留 2 个/)).toBeInTheDocument();
    expect((uploadedGroup as HTMLElement).textContent).not.toContain('secret-a');
    expect((uploadedGroup as HTMLElement).textContent).not.toContain('https://');
    expect(dialog.textContent).not.toMatch(/path|路径/i);

    await user.type(within(dialog).getByLabelText('订阅名称'), '自定义订阅');
    await user.click(within(uploadedGroup).getByRole('radio', { name: /新线路B/ }));
    await user.click(await within(dialog).findByRole('button', { name: '保存并复制链接' }));

    const dialogAfterSave = await screen.findByRole('dialog', { name: /配置订阅/ });
    expect(await within(dialogAfterSave).findByText('自定义订阅')).toBeInTheDocument();
    expect(
      within(dialogAfterSave).getByText('Clash · 自定义.yaml · 新线路B'),
    ).toBeInTheDocument();

    // 原有订阅保持原模板与原选择
    const stored = await api.subscriptions.list();
    expect(stored).toHaveLength(2);
    expect(stored.find((item) => item.id === existing.id)).toMatchObject({
      name: '原有订阅',
      templateVersionId: 'tpl-clash-daily',
      file: '日常使用.yaml',
      targetId: '主力线路',
      limit: 5,
    });

    // 再次新建：按 Clash 最近保存的模板与选择项复用
    await user.click(within(dialogAfterSave).getByRole('button', { name: /新建订阅/ }));
    expect(await within(dialogAfterSave).findByRole('heading', { name: '新建配置订阅' })).toBeInTheDocument();
    expect(within(dialogAfterSave).getByText('自定义.yaml', { selector: 'strong' })).toBeInTheDocument();
    expect(
      within(await within(dialogAfterSave).findByRole('radiogroup', { name: '替换项' })).getByRole(
        'radio',
        { name: /新线路B/ },
      ),
    ).toBeChecked();

    // 依次上传四类会被拒绝的模板：错误提示、阻止保存、原有记录不变
    const rejectedCases: Array<[string, string, RegExp]> = [
      [
        'no-target.yaml',
        `mixed-port: 7890
proxy-providers:
  本地:
    type: file
    path: ./local.yaml
`,
        /没有可替换的地址/,
      ],
      [
        'duplicate.yaml',
        `proxy-providers:
  main:
    type: http
    url: "https://one.example.com/a.yaml"
    url: "https://two.example.com/b.yaml"
`,
        /重复键/,
      ],
      [
        'shared.yaml',
        `proxy-providers:
  primary: &shared_provider
    type: http
    url: "https://primary.example.com/a.yaml"
  mirror: *shared_provider
`,
        /共享引用/,
      ],
      [
        'sensitive.yaml',
        `proxy-providers:
  main:
    type: http
    url: "https://subs.example.com/a.yaml"
    headers:
      Authorization: "Bearer secret-token"
`,
        /请求头可能转发凭据/,
      ],
    ];
    const createSpy = vi.spyOn(api.subscriptions, 'create');
    for (const [filename, content, expectedError] of rejectedCases) {
      await user.upload(
        within(dialogAfterSave).getByLabelText('上传模板文件'),
        new File([content], filename, { type: 'text/yaml' }),
      );
      expect(await within(dialogAfterSave).findByText(expectedError)).toBeInTheDocument();
      await user.click(within(dialogAfterSave).getByRole('button', { name: '保存并复制链接' }));
      expect(await api.subscriptions.list()).toHaveLength(2);
    }
    expect(createSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    createSpy.mockRestore();
  });

  it('上传 QX 模板按标签与行号单选，BOM/CRLF 行号准确，并拒绝无目标与重复键', async () => {
    const { api, user } = await renderLoggedInApp();
    const dialog = await openSubscriptions(user, 'form');
    await user.click(within(dialog).getByRole('radio', { name: 'Quantumult X' }));
    const uploadInput = within(dialog).getByLabelText('上传模板文件') as HTMLInputElement;

    const qxTemplate = '\uFEFF[server_remote]\r\nhttps://same.example.com/a, tag=节点A, enabled=true\r\nhttps://same.example.com/b\r\nhttps://same.example.com/c, tag=节点A\r\n';
    await user.upload(
      uploadInput,
      new File([qxTemplate], '同名线路.conf', { type: 'text/plain' }),
    );
    expect(await within(dialog).findByText('同名线路.conf', { selector: 'strong' })).toBeInTheDocument();
    const group = await within(dialog).findByRole('radiogroup', { name: '替换项' });
    const radios = within(group).getAllByRole('radio') as HTMLInputElement[];
    expect(radios.map((radio) => radio.value)).toEqual(['line:2', 'line:3', 'line:4']);
    expect(radios.every((radio) => !radio.checked)).toBe(true);
    for (const label of ['节点A · 第 2 行', '（无标签） · 第 3 行', '节点A · 第 4 行']) {
      expect(within(group).getByText(label)).toBeInTheDocument();
    }
    expect(within(group).getAllByText('same.example.com/***')).toHaveLength(3);
    expect(within(dialog).getByText(/共 3 个远程来源，保留 2 个/)).toBeInTheDocument();

    await user.click(within(group).getByRole('radio', { name: /无标签/ }));
    expect(within(group).getByRole('radio', { name: /无标签/ })).toBeChecked();
    expect(within(group).getByRole('radio', { name: /第 2 行/ })).not.toBeChecked();
    expect(within(dialog).getByText(/仅替换「/)).toHaveTextContent('（无标签） · 第 3 行');

    await user.upload(
      uploadInput,
      new File([`[server_remote]\n; https://disabled.example.com/x, tag=仅注释\n`], '无目标.conf'),
    );
    expect(await within(dialog).findByText(/没有可替换的地址/)).toBeInTheDocument();
    await user.upload(
      uploadInput,
      new File(
        [`[server_remote]\nhttps://same.example.com/a, tag=A, tag=B\n`],
        '重复键.conf',
      ),
    );
    expect(await within(dialog).findByText(/模板包含重复键/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(await api.subscriptions.list()).toHaveLength(0);
  });

  it('名称去空白后判空并校验单字符与 60/61 长度边界', async () => {
    const { api, user } = await renderLoggedInApp();
    stubClipboard(async () => undefined);
    const dialog = await openSubscriptions(user, 'form');
    const nameInput = within(dialog).getByLabelText('订阅名称');
    await user.type(nameInput, '   ');
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(within(dialog).getByText('请填写订阅名称')).toBeInTheDocument();
    expect(nameInput).toHaveFocus();

    const group = await within(dialog).findByRole('radiogroup', { name: '替换项' });
    await user.click(within(group).getByRole('radio', { name: /主力线路/ }));

    // 表单内自定义上限：回车只应用上限，不提交外层新建表单
    await user.click(within(dialog).getByRole('button', { name: '每个地区最多 5 个' }));
    await user.click(await screen.findByRole('button', { name: '自定义数量…' }));
    const customInput = screen.getByLabelText('每个地区最多保留');
    await user.clear(customInput);
    await user.type(customInput, '2{Enter}');
    expect(within(dialog).getByRole('button', { name: '每个地区最多 2 个' })).toBeInTheDocument();
    expect(within(dialog).getByRole('heading', { name: '新建配置订阅' })).toBeInTheDocument();
    expect(await api.subscriptions.list()).toHaveLength(0);

    fireEvent.change(nameInput, { target: { value: '名'.repeat(61) } });
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(within(dialog).getByText('订阅名称不能超过 60 个字符')).toBeInTheDocument();
    expect(nameInput).toHaveFocus();
    expect(await api.subscriptions.list()).toHaveLength(0);

    const maxName = '名'.repeat(60);
    fireEvent.change(nameInput, { target: { value: `  ${maxName}  ` } });
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(await within(dialog).findByText(maxName)).toBeInTheDocument();
    expect((await api.subscriptions.list())[0]?.name).toBe(maxName);

    await user.click(within(dialog).getByRole('button', { name: /新建订阅/ }));
    await fillValidForm(user, dialog, '甲');
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(await within(dialog).findByText('甲')).toBeInTheDocument();
    const stored = await api.subscriptions.list();
    expect(stored).toHaveLength(2);
    expect(stored.map((item) => item.name)).toEqual(['甲', maxName]);
    expect(stored.find((item) => item.name === maxName)?.limit).toBe(2);
  });

  it('按客户端复用最近模板与选择项；返回和关闭不保存草稿；表单上限独立于首页', async () => {
    const { api, user } = await renderLoggedInApp();
    stubClipboard(async () => undefined);
    const dialog = await openSubscriptions(user, 'form');
    await user.type(within(dialog).getByLabelText('订阅名称'), '日常完整版');
    const clashGroup = await within(dialog).findByRole('radiogroup', { name: '替换项' });
    await user.click(within(clashGroup).getByRole('radio', { name: /备用线路/ }));

    // 表单内把上限从首页带入的 5 改为 3，首页保持 5
    await user.click(within(dialog).getByRole('button', { name: '每个地区最多 5 个' }));
    await user.click(
      within(await screen.findByRole('group', { name: '每个地区最多保留的出口数' })).getByRole(
        'button',
        { name: '每个地区 3 个' },
      ),
    );
    expect(within(dialog).getByRole('button', { name: '每个地区最多 3 个' })).toBeInTheDocument();
    expect(screen.getByTestId('app-shell').querySelector('.home-limit')?.textContent).toContain(
      '每个地区最多 5 个',
    );
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(await within(dialog).findByText('日常完整版')).toBeInTheDocument();

    // 有记录后「新建订阅」复用 Clash 最近模板和选择项，但上限仍取首页当前值 5
    await user.click(within(dialog).getByRole('button', { name: /新建订阅/ }));
    expect(await within(dialog).findByRole('heading', { name: '新建配置订阅' })).toBeInTheDocument();
    expect(within(dialog).getByLabelText('订阅名称')).toHaveValue('');
    expect(within(dialog).getByText('日常使用.yaml', { selector: 'strong' })).toBeInTheDocument();
    expect(
      within(await within(dialog).findByRole('radiogroup', { name: '替换项' })).getByRole('radio', {
        name: /备用线路/,
      }),
    ).toBeChecked();
    expect(within(dialog).getByRole('button', { name: '每个地区最多 5 个' })).toBeInTheDocument();

    // 改文件只作用于当前新草稿；返回不保存草稿
    await user.type(within(dialog).getByLabelText('订阅名称'), '半截草稿');
    await user.selectOptions(within(dialog).getByLabelText('选择模板文件'), 'tpl-clash-travel');
    expect(within(dialog).getByRole('radio', { name: /出差线路/ })).toBeChecked();
    await user.click(within(dialog).getByRole('button', { name: '返回配置订阅列表' }));
    expect(await within(dialog).findByRole('heading', { name: /配置订阅/ })).toBeInTheDocument();
    expect(within(dialog).getByText('日常完整版')).toBeInTheDocument();
    expect(await api.subscriptions.list()).toHaveLength(1);
    expect((await api.subscriptions.list())[0]).toMatchObject({
      file: '日常使用.yaml',
      targetId: '备用线路',
      limit: 3,
    });

    await user.click(within(dialog).getByRole('button', { name: /新建订阅/ }));
    expect(within(dialog).getByLabelText('订阅名称')).toHaveValue('');
    expect(within(dialog).getByText('日常使用.yaml', { selector: 'strong' })).toBeInTheDocument();
    expect(within(dialog).getByRole('radio', { name: /备用线路/ })).toBeChecked();

    // 关闭弹窗后重新打开同样不保留草稿
    await user.type(within(dialog).getByLabelText('订阅名称'), '关闭丢弃');
    await user.click(within(dialog).getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const reopened = await openSubscriptions(user, 'list');
    await user.click(within(reopened).getByRole('button', { name: /新建订阅/ }));
    expect(await within(reopened).findByLabelText('订阅名称')).toHaveValue('');
    expect(within(reopened).getByRole('radio', { name: /备用线路/ })).toBeChecked();

    // 为 Clash 新建不同模板的记录后，新建表单复用最近一份；QX 独立复用其最近选择
    await user.type(within(reopened).getByLabelText('订阅名称'), '出差专用');
    await user.selectOptions(within(reopened).getByLabelText('选择模板文件'), 'tpl-clash-travel');
    await user.click(await within(reopened).findByRole('button', { name: '保存并复制链接' }));
    expect(await within(reopened).findByText('出差专用')).toBeInTheDocument();

    await user.click(within(reopened).getByRole('button', { name: /新建订阅/ }));
    expect(within(reopened).getByText('出差使用.yaml', { selector: 'strong' })).toBeInTheDocument();
    expect(within(reopened).getByRole('radio', { name: /出差线路/ })).toBeChecked();
    await user.click(within(reopened).getByRole('radio', { name: 'Quantumult X' }));
    await user.selectOptions(within(reopened).getByLabelText('选择模板文件'), 'tpl-qx-daily');
    const qxGroup = await within(reopened).findByRole('radiogroup', { name: '替换项' });
    await user.click(within(qxGroup).getByRole('radio', { name: /第 13 行/ }));
    await user.type(within(reopened).getByLabelText('订阅名称'), '手机专用');
    await user.click(within(reopened).getByRole('button', { name: '每个地区最多 5 个' }));
    await user.click(
      within(await screen.findByRole('group', { name: '每个地区最多保留的出口数' })).getByRole(
        'button',
        { name: '每个地区 1 个' },
      ),
    );
    await user.click(within(reopened).getByRole('button', { name: '保存并复制链接' }));
    expect(await within(reopened).findByText('手机专用')).toBeInTheDocument();

    await user.click(within(reopened).getByRole('button', { name: /新建订阅/ }));
    expect(within(reopened).getByText('出差使用.yaml', { selector: 'strong' })).toBeInTheDocument();
    expect(within(reopened).getByRole('radio', { name: /出差线路/ })).toBeChecked();
    await user.click(within(reopened).getByRole('radio', { name: 'Quantumult X' }));
    expect(within(reopened).getByText('日常使用.conf', { selector: 'strong' })).toBeInTheDocument();
    expect(within(reopened).getByRole('radio', { name: /第 13 行/ })).toBeChecked();

    // 首页上限变化只影响新建表单带入值，不改已有订阅
    await user.click(within(reopened).getByRole('button', { name: '关闭' }));
    const homeLimitButton = screen.getByRole('button', { name: '每个地区最多 5 个' });
    await user.click(homeLimitButton);
    await user.click(
      within(await screen.findByRole('group', { name: '每个地区最多保留的出口数' })).getByRole(
        'button',
        { name: '每个地区 10 个' },
      ),
    );
    const afterLimit = await openSubscriptions(user, 'list');
    expect(within(afterLimit).getByText('3 个')).toBeInTheDocument();
    expect(within(afterLimit).getByText('1 个')).toBeInTheDocument();
    await user.click(within(afterLimit).getByRole('button', { name: /新建订阅/ }));
    expect(
      within(afterLimit).getByRole('button', { name: '每个地区最多 10 个' }),
    ).toBeInTheDocument();
  });
});

describe('配置订阅 · 保存、确认与复制状态', () => {
  it('保存失败保留输入并聚焦错误；保存中禁用重复提交', async () => {
    const { api, user } = await renderLoggedInApp();
    const dialog = await openSubscriptions(user, 'form');
    await fillValidForm(user, dialog, '失败重试');
    const originalCreate = api.subscriptions.create.bind(api.subscriptions);
    const createSpy = vi.spyOn(api.subscriptions, 'create');
    createSpy.mockRejectedValueOnce(
      new ApiRequestError('INVALID_REQUEST', '模板替换项无效', { status: 400 }),
    );

    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(await within(dialog).findByText('模板替换项无效')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('订阅名称')).toHaveValue('失败重试');
    expect(within(dialog).getByLabelText('订阅名称')).toBeEnabled();
    expect(within(dialog).getByRole('radio', { name: /主力线路/ })).toBeChecked();
    expect(await api.subscriptions.list()).toHaveLength(0);

    // 慢请求：显示正在保存并禁用重复提交
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    createSpy.mockImplementationOnce(async (input, requestId) => {
      await gate;
      return originalCreate(input, requestId);
    });
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    const pendingButton = await within(dialog).findByRole('button', { name: '正在保存…' });
    expect(pendingButton).toBeDisabled();
    expect(within(dialog).getByLabelText('订阅名称')).toBeDisabled();
    expect(createSpy).toHaveBeenCalledTimes(2);
    release();
    await waitFor(() =>
      expect(within(dialog).getByRole('heading', { name: /配置订阅/ })).toBeInTheDocument(),
    );
    expect(await within(dialog).findByText('失败重试')).toBeInTheDocument();
    expect(createSpy).toHaveBeenCalledTimes(2);
  });

  it('提交丢响应时显示正在确认保存结果，用同一请求标识重试并定位对应短编号', async () => {
    const { api, user } = await renderLoggedInApp();
    const writeText = stubClipboard(async () => undefined);
    const dialog = await openSubscriptions(user, 'form');
    await user.type(within(dialog).getByLabelText('订阅名称'), '确认重试');
    const group = await within(dialog).findByRole('radiogroup', { name: '替换项' });
    await user.click(within(group).getByRole('radio', { name: /主力线路/ }));

    const originalCreate = api.subscriptions.create.bind(api.subscriptions);
    const createSpy = vi.spyOn(api.subscriptions, 'create');
    createSpy.mockImplementationOnce(async (input, requestId) => {
      await originalCreate(input, requestId);
      throw new TypeError('Failed to fetch');
    });

    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(await within(dialog).findByText('正在确认保存结果')).toBeInTheDocument();
    expect(within(dialog).getByText(/同一操作标识和请求内容核对/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText('订阅名称')).toHaveValue('确认重试');
    expect(within(dialog).getByLabelText('订阅名称')).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: '保存并复制链接' })).not.toBeInTheDocument();
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(await api.subscriptions.list()).toHaveLength(1);

    await user.click(within(dialog).getByRole('button', { name: '确认保存结果' }));
    const listHeading = await within(dialog).findByRole('heading', { name: /配置订阅/ });
    expect(listHeading).toBeInTheDocument();
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(createSpy.mock.calls[1]?.[1]).toBe(createSpy.mock.calls[0]?.[1]);
    expect(createSpy.mock.calls[1]?.[0]).toEqual(createSpy.mock.calls[0]?.[0]);

    const stored = await api.subscriptions.list();
    expect(stored).toHaveLength(1);
    const saved = stored[0]!;
    expect(await within(dialog).findByText(`#${saved.shortId}`)).toBeInTheDocument();
    expect(
      await screen.findByText(`已保存订阅「确认重试」#${saved.shortId}`),
    ).toBeInTheDocument();
    const moreButton = within(dialog).getByRole('button', {
      name: `「确认重试」#${saved.shortId} 的详情和操作`,
    });
    await waitFor(() => expect(moreButton).toHaveFocus());
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(saved.link));
  });

  it('服务端 500 同样进入正在确认保存结果，并可重试确认', async () => {
    const { api, user } = await renderLoggedInApp();
    stubClipboard(async () => undefined);
    const dialog = await openSubscriptions(user, 'form');
    await fillValidForm(user, dialog, '五百重试');
    const createSpy = vi.spyOn(api.subscriptions, 'create');
    createSpy.mockRejectedValueOnce(
      new ApiRequestError('INTERNAL_ERROR', '服务内部错误', { status: 500 }),
    );

    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(await within(dialog).findByText('正在确认保存结果')).toBeInTheDocument();
    expect(await within(dialog).findByText(/请检查网络后重试确认/)).toBeInTheDocument();
    expect(await api.subscriptions.list()).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: '确认保存结果' }));
    expect(await within(dialog).findByText('五百重试')).toBeInTheDocument();
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(createSpy.mock.calls[1]?.[1]).toBe(createSpy.mock.calls[0]?.[1]);
    expect(await api.subscriptions.list()).toHaveLength(1);
  });

  it('提交丢响应后关闭重开仅保留一条记录，再次复制不新增', async () => {
    const { api, user } = await renderLoggedInApp();
    const writeText = stubClipboard(async () => undefined);
    const dialog = await openSubscriptions(user, 'form');
    await fillValidForm(user, dialog, '丢响应');
    const originalCreate = api.subscriptions.create.bind(api.subscriptions);
    const createSpy = vi.spyOn(api.subscriptions, 'create');
    createSpy.mockImplementationOnce(async (input, requestId) => {
      await originalCreate(input, requestId);
      throw new TypeError('Failed to fetch');
    });
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(await within(dialog).findByText('正在确认保存结果')).toBeInTheDocument();
    const saved = (await api.subscriptions.list())[0]!;

    // 关闭重开：列表直接显示已保存的唯一记录
    await user.click(within(dialog).getByRole('button', { name: '关闭' }));
    const reopened = await openSubscriptions(user, 'list');
    expect(await within(reopened).findByText(`#${saved.shortId}`)).toBeInTheDocument();
    expect(await api.subscriptions.list()).toHaveLength(1);
    expect(createSpy).toHaveBeenCalledTimes(1);

    const copyButton = within(reopened).getByRole('button', {
      name: `复制「丢响应」#${saved.shortId} 的链接`,
    });
    await user.click(copyButton);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(saved.link));
    expect(await api.subscriptions.list()).toHaveLength(1);
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it('撤销后迟到重试使用同一请求标识但不能重建记录', async () => {
    const { api, user } = await renderLoggedInApp();
    const dialog = await openSubscriptions(user, 'form');
    await fillValidForm(user, dialog, '迟到重试');
    const originalCreate = api.subscriptions.create.bind(api.subscriptions);
    const createSpy = vi.spyOn(api.subscriptions, 'create');
    createSpy.mockImplementationOnce(async (input, requestId) => {
      await originalCreate(input, requestId);
      throw new TypeError('Failed to fetch');
    });
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(await within(dialog).findByText('正在确认保存结果')).toBeInTheDocument();
    const created = (await api.subscriptions.list())[0]!;
    await api.subscriptions.remove(created.id);
    await user.click(within(dialog).getByRole('button', { name: '确认保存结果' }));
    expect(await within(dialog).findByText('该订阅已撤销，不能恢复')).toBeInTheDocument();
    expect(within(dialog).queryByText('正在确认保存结果')).not.toBeInTheDocument();
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(createSpy.mock.calls[1]?.[1]).toBe(createSpy.mock.calls[0]?.[1]);
    expect(await api.subscriptions.list()).toHaveLength(0);
  });

  it('保存后自动复制失败仍保留已保存订阅，并提示可再次复制同一地址', async () => {
    const { api, user } = await renderLoggedInApp();
    const failingWrite = vi.fn(async () => {
      throw new Error('clipboard denied');
    });
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: failingWrite },
      configurable: true,
      writable: true,
    });
    stubExecCommand(false);
    const dialog = await openSubscriptions(user, 'form');
    await fillValidForm(user, dialog, '复制失败保留');
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));

    const saved = (await api.subscriptions.list())[0]!;
    expect(await within(dialog).findByText(`#${saved.shortId}`)).toBeInTheDocument();
    expect(await screen.findByText(`已保存订阅「复制失败保留」#${saved.shortId}`)).toBeInTheDocument();
    expect(await within(dialog).findByText(/已保存，但复制链接失败/)).toBeInTheDocument();
    const failedButton = within(dialog).getByRole('button', {
      name: `复制「复制失败保留」#${saved.shortId} 的链接，复制失败，请重试`,
    });
    expect(failedButton).toBeInTheDocument();
    expect(failingWrite).toHaveBeenCalledWith(saved.link);
    expect(await api.subscriptions.list()).toHaveLength(1);

    const retryWrite = stubClipboard(async () => undefined);
    await user.click(failedButton);
    await waitFor(() => expect(retryWrite).toHaveBeenCalledWith(saved.link));
    expect(await within(dialog).findByText('✓ 已复制')).toBeInTheDocument();
    await waitFor(() =>
      expect(within(dialog).queryByText(/已保存，但复制链接失败/)).not.toBeInTheDocument(),
    );
    expect(await api.subscriptions.list()).toHaveLength(1);
    expect((await api.subscriptions.list())[0]?.link).toBe(saved.link);
  });
});

describe('配置订阅 · 列表、短编号、改名与删除', () => {
  it('同名记录按短编号区分，详情信息完整；改名只改名称、校验边界并保持链接', async () => {
    const { api, user } = await renderLoggedInApp();
    stubClipboard(async () => undefined);
    const first = await seedSubscription(api, { name: '日常订阅', limit: 1 });
    const second = await seedSubscription(api, { name: '日常订阅', limit: 5 });
    expect(first.shortId).not.toBe(second.shortId);
    expect(first.link).not.toBe(second.link);

    const dialog = await openSubscriptions(user, 'list');
    expect(await within(dialog).findAllByText('日常订阅')).toHaveLength(2);
    expect(within(dialog).getByText(`#${first.shortId}`)).toBeInTheDocument();
    expect(within(dialog).getByText(`#${second.shortId}`)).toBeInTheDocument();

    const firstMore = within(dialog).getByRole('button', {
      name: `「日常订阅」#${first.shortId} 的详情和操作`,
    });
    await user.click(firstMore);
    const menu = await screen.findByRole('group', { name: '订阅详情和操作' });
    expect(within(menu).getByText(`短编号 #${first.shortId}`)).toBeInTheDocument();
    expect(within(menu).getByText(/Clash · 日常使用.yaml · 主力线路/)).toBeInTheDocument();
    expect(within(menu).getByText(/每地区最多 1 个 · 脱敏域名 subs\.example\.com\/\*\*\*/)).toBeInTheDocument();
    await user.click(within(menu).getByRole('button', { name: '重命名' }));
    const renameHeading = await within(dialog).findByRole('heading', { name: '重命名订阅' });
    expect(renameHeading).toBeInTheDocument();
    const renameInput = within(dialog).getByLabelText('订阅名称');
    expect(renameInput).toHaveValue('日常订阅');
    expect(renameInput).toHaveFocus();

    // 空白名称与超长名称
    await user.clear(renameInput);
    await user.type(renameInput, '   ');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(within(dialog).getByText('请填写订阅名称')).toBeInTheDocument();
    expect(renameInput).toHaveFocus();

    fireEvent.change(renameInput, { target: { value: '名'.repeat(61) } });
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(within(dialog).getByText('订阅名称不能超过 60 个字符')).toBeInTheDocument();
    expect(renameInput).toHaveFocus();

    // 单字符可保存；链接保持不变
    await user.clear(renameInput);
    await user.type(renameInput, '甲');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(await within(dialog).findByText('甲')).toBeInTheDocument();
    expect(
      await within(dialog).findByRole('button', {
        name: `「甲」#${first.shortId} 的详情和操作`,
      }),
    ).toHaveFocus();
    const afterSingle = await api.subscriptions.list();
    expect(afterSingle.find((item) => item.id === first.id)?.link).toBe(first.link);
    expect(afterSingle.find((item) => item.id === second.id)?.name).toBe('日常订阅');

    // 60 字符边界可保存
    await user.click(
      within(dialog).getByRole('button', { name: `「甲」#${first.shortId} 的详情和操作` }),
    );
    await user.click(
      within(await screen.findByRole('group', { name: '订阅详情和操作' })).getByRole('button', {
        name: '重命名',
      }),
    );
    const renameAgain = within(dialog).getByLabelText('订阅名称');
    const maxName = '名'.repeat(60);
    fireEvent.change(renameAgain, { target: { value: maxName } });
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(await within(dialog).findByText(maxName)).toBeInTheDocument();
    expect((await api.subscriptions.list()).find((item) => item.id === first.id)?.link).toBe(
      first.link,
    );
  });

  it('删除确认默认聚焦取消并提示关联地址失效与设备残留；失败保留，确认只删除所选', async () => {
    const { api, user } = await renderLoggedInApp();
    stubClipboard(async () => undefined);
    const first = await seedSubscription(api, { name: '同名订阅', limit: 1 });
    const second = await seedSubscription(api, { name: '同名订阅', limit: 5 });
    const dialog = await openSubscriptions(user, 'list');
    await within(dialog).findByText(`#${first.shortId}`);

    const firstMore = within(dialog).getByRole('button', {
      name: `「同名订阅」#${first.shortId} 的详情和操作`,
    });
    await user.click(firstMore);
    await user.click(
      within(await screen.findByRole('group', { name: '订阅详情和操作' })).getByRole('button', {
        name: '删除',
      }),
    );
    expect(await within(dialog).findByRole('heading', { name: '删除配置订阅' })).toBeInTheDocument();
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    expect(cancel).toHaveFocus();
    const warning = within(dialog).getByText(/确定删除「同名订阅」#/);
    expect(warning).toHaveTextContent(first.shortId);
    expect(warning).toHaveTextContent('完整配置链接和专属节点订阅将同时失效');
    expect(warning).toHaveTextContent('设备上已导入的节点可能仍会显示');
    expect(within(dialog).getByRole('button', { name: '确认删除' })).toHaveAccessibleDescription(
      /确定删除「同名订阅」#/,
    );
    expect(within(dialog).getByText(/每地区最多 1 个/)).toBeInTheDocument();

    await user.click(cancel);
    expect(
      await within(dialog).findByRole('button', {
        name: `「同名订阅」#${first.shortId} 的详情和操作`,
      }),
    ).toHaveFocus();
    expect(await api.subscriptions.list()).toHaveLength(2);

    // 删除失败：保留确认界面与两条记录
    const originalRemove = api.subscriptions.remove.bind(api.subscriptions);
    const removeSpy = vi.spyOn(api.subscriptions, 'remove');
    removeSpy.mockRejectedValueOnce(
      new ApiRequestError('INTERNAL_ERROR', '删除配置订阅失败，请稍后重试', { status: 500 }),
    );
    await user.click(
      within(dialog).getByRole('button', { name: `「同名订阅」#${first.shortId} 的详情和操作` }),
    );
    await user.click(
      within(await screen.findByRole('group', { name: '订阅详情和操作' })).getByRole('button', {
        name: '删除',
      }),
    );
    await user.click(within(dialog).getByRole('button', { name: '确认删除' }));
    expect(await within(dialog).findByText('删除配置订阅失败，请稍后重试')).toBeInTheDocument();
    expect(within(dialog).getByRole('heading', { name: '删除配置订阅' })).toBeInTheDocument();
    expect(await api.subscriptions.list()).toHaveLength(2);
    removeSpy.mockImplementationOnce(originalRemove);

    await user.click(within(dialog).getByRole('button', { name: '确认删除' }));
    expect(await within(dialog).findByRole('heading', { name: /配置订阅/ })).toBeInTheDocument();
    await waitFor(() =>
      expect(within(dialog).queryByText(`#${first.shortId}`)).not.toBeInTheDocument(),
    );
    expect(within(dialog).getByText(`#${second.shortId}`)).toBeInTheDocument();
    expect(await api.subscriptions.list()).toHaveLength(1);
    expect((await api.subscriptions.list())[0]?.id).toBe(second.id);

    // 删除最后一条后回到新建表单
    await user.click(
      within(dialog).getByRole('button', { name: `「同名订阅」#${second.shortId} 的详情和操作` }),
    );
    await user.click(
      within(await screen.findByRole('group', { name: '订阅详情和操作' })).getByRole('button', {
        name: '删除',
      }),
    );
    await user.click(within(dialog).getByRole('button', { name: '确认删除' }));
    expect(await within(dialog).findByRole('heading', { name: '新建配置订阅' })).toBeInTheDocument();
    expect(within(dialog).getByLabelText('订阅名称')).toHaveFocus();
    expect(await api.subscriptions.list()).toHaveLength(0);
  });

  it('跨标签页不整表覆盖：外部新增/删除与首页上限调整不丢失记录，禁用本地存储仍可操作', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    const { api, user } = await renderLoggedInApp();
    stubClipboard(async () => undefined);
    const first = await seedSubscription(api, { name: '同名配置', limit: 1 });
    const second = await seedSubscription(api, { name: '同名配置', limit: 5 });

    const dialog = await openSubscriptions(user, 'list');
    await within(dialog).findByText(`#${first.shortId}`);
    expect(within(dialog).getByText('1 个')).toBeInTheDocument();
    expect(within(dialog).getByText('5 个')).toBeInTheDocument();

    // B 改首页到 10：已有同名配置及其独立上限保持不变，新建表单带入 10
    await user.click(within(dialog).getByRole('button', { name: '关闭' }));
    await user.click(screen.getByRole('button', { name: '每个地区最多 5 个' }));
    await user.click(
      within(await screen.findByRole('group', { name: '每个地区最多保留的出口数' })).getByRole(
        'button',
        { name: '每个地区 10 个' },
      ),
    );
    const afterHomeTen = await openSubscriptions(user, 'list');
    expect(await within(afterHomeTen).findByText(`#${first.shortId}`)).toBeInTheDocument();
    expect(within(afterHomeTen).getByText('1 个')).toBeInTheDocument();
    expect(within(afterHomeTen).getByText('5 个')).toBeInTheDocument();
    await user.click(within(afterHomeTen).getByRole('button', { name: /新建订阅/ }));
    expect(
      within(afterHomeTen).getByRole('button', { name: '每个地区最多 10 个' }),
    ).toBeInTheDocument();
    await user.click(within(afterHomeTen).getByRole('button', { name: '返回配置订阅列表' }));
    const listDialog = await screen.findByRole('dialog', { name: /配置订阅/ });
    await within(listDialog).findByText(`#${first.shortId}`);

    // 另一标签页新增记录，窗口重新聚焦后列表同步而不是整表覆盖
    const external = await api.subscriptions.create(
      {
        name: '另一标签页新增',
        client: 'clash',
        template: { kind: 'stored', templateVersionId: 'tpl-clash-travel' },
        targetId: '出差线路',
        limit: 10,
      },
      'other-tab-create',
    );
    window.dispatchEvent(new Event('focus'));
    expect(await within(listDialog).findByText(`#${external.shortId}`)).toBeInTheDocument();
    expect(within(listDialog).getByText(`#${first.shortId}`)).toBeInTheDocument();
    expect(within(listDialog).getByText(`#${second.shortId}`)).toBeInTheDocument();

    // 改名一条记录不会覆盖外部新增或其他记录
    await user.click(
      within(listDialog).getByRole('button', { name: `「同名配置」#${first.shortId} 的详情和操作` }),
    );
    await user.click(
      within(await screen.findByRole('group', { name: '订阅详情和操作' })).getByRole('button', {
        name: '重命名',
      }),
    );
    const renameInput = within(listDialog).getByLabelText('订阅名称');
    await user.clear(renameInput);
    await user.type(renameInput, '已改名');
    await user.click(within(listDialog).getByRole('button', { name: '保存' }));
    expect(await within(listDialog).findByText('已改名')).toBeInTheDocument();
    expect(within(listDialog).getByText(`#${external.shortId}`)).toBeInTheDocument();
    expect(within(listDialog).getByText(`#${second.shortId}`)).toBeInTheDocument();
    expect(await api.subscriptions.list()).toHaveLength(3);

    // 另一标签页删除第二份，列表同步后不复活；最后改首页上限到 3，已保存上限不变
    await api.subscriptions.remove(second.id);
    window.dispatchEvent(new Event('focus'));
    await waitFor(() =>
      expect(within(listDialog).queryByText(`#${second.shortId}`)).not.toBeInTheDocument(),
    );
    await user.click(within(listDialog).getByRole('button', { name: '关闭' }));

    await user.click(screen.getByRole('button', { name: '每个地区最多 10 个' }));
    await user.click(
      within(await screen.findByRole('group', { name: '每个地区最多保留的出口数' })).getByRole(
        'button',
        { name: '每个地区 3 个' },
      ),
    );
    const reopened = await openSubscriptions(user, 'list');
    expect(await within(reopened).findByText(`#${first.shortId}`)).toBeInTheDocument();
    expect(within(reopened).getByText('已改名')).toBeInTheDocument();
    expect(within(reopened).getByText(`#${external.shortId}`)).toBeInTheDocument();
    expect(within(reopened).queryByText(`#${second.shortId}`)).not.toBeInTheDocument();
    expect(within(reopened).getByText('1 个')).toBeInTheDocument();
    expect(within(reopened).getByText('10 个')).toBeInTheDocument();
    expect(await api.subscriptions.list()).toHaveLength(2);

    getItem.mockRestore();
    setItem.mockRestore();
  });
});
