// Copyright (c) 2026 Thirteen-Moons
// Licensed under AGPL-3.0
// Derivative works must retain attribution to Thirteen-Moons

/**
 * Theme Character Bind v1.0.0 - SillyTavern Extension
 * 将UI主题预设和背景展开方式与角色/群聊绑定
 */

// ========== 导入依赖 ==========
import { eventSource, event_types } from '../../../events.js';
import { this_chid, characters } from '../../../../script.js';
import { groups, selected_group } from '../../../group-chats.js';
import { background_settings } from '../../../backgrounds.js';
import { writeExtensionField } from '../../../extensions.js';

// ========== 常量 ==========
const EXTENSION_NAME = 'theme-character-bind';
const DEFAULT_SETTINGS = {
    enabled: false,
    bindings: {},
};

const BG_FITTING_OPTIONS = [
    { value: 'classic', label: '经典' },
    { value: 'cover', label: '填充' },
    { value: 'contain', label: '不变换' },
    { value: 'stretch', label: '拉伸' },
    { value: 'center', label: '居中' },
];

// ========== 状态 ==========
let extensionSettings = { ...DEFAULT_SETTINGS };
let isApplying = false;
let lastAppliedEntityId = null;
let applyTimeout = null;
let themeObserver = null;

// ========== 工具函数 ==========

/**
 * 获取当前实体ID（角色或群聊）
 * @returns {string|null}
 */
function getCurrentEntityId() {
    if (selected_group) {
        return `group_${selected_group}`;
    }
    if (this_chid !== undefined && characters[this_chid]) {
        return `char_${characters[this_chid].avatar}`;
    }
    return null;
}

/**
 * 获取实体显示名称
 * @param {string} entityId
 * @returns {string}
 */
function getEntityDisplayName(entityId) {
    if (entityId.startsWith('group_')) {
        const groupId = entityId.replace('group_', '');
        const group = groups.find(g => g.id === groupId);
        return group?.name || `群聊 ${groupId}`;
    }
    if (entityId.startsWith('char_')) {
        const avatar = entityId.replace('char_', '');
        const char = characters.find(c => c.avatar === avatar);
        return char?.name || avatar;
    }
    return entityId;
}

/**
 * HTML转义
 * @param {string} text
 * @returns {string}
 */
function escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = String(text);
    return div.innerHTML;
}

// ========== 数据管理 ==========

/**
 * 从localStorage加载插件本地设置
 * @returns {object}
 */
function loadLocalSettings() {
    try {
        const saved = localStorage.getItem(`${EXTENSION_NAME}-settings`);
        if (saved) {
            const parsed = JSON.parse(saved);
            return { ...DEFAULT_SETTINGS, ...parsed };
        }
    } catch (e) {
        console.error(`[${EXTENSION_NAME}] 加载本地设置失败:`, e);
    }
    return { ...DEFAULT_SETTINGS };
}

/**
 * 保存插件本地设置到localStorage
 */
function saveLocalSettings() {
    try {
        localStorage.setItem(`${EXTENSION_NAME}-settings`, JSON.stringify(extensionSettings));
    } catch (e) {
        console.error(`[${EXTENSION_NAME}] 保存本地设置失败:`, e);
    }
}

/**
 * 从角色卡读取绑定数据
 * @param {string} entityId
 * @returns {object|null}
 */
function getCardBinding(entityId) {
    if (!entityId.startsWith('char_')) return null;
    const avatar = entityId.replace('char_', '');
    const char = characters.find(c => c.avatar === avatar);
    if (!char?.data?.extensions?.[EXTENSION_NAME]) return null;
    return char.data.extensions[EXTENSION_NAME];
}

/**
 * 获取生效的绑定配置（四层优先级）
 * @param {string} entityId
 * @returns {object|null}
 */
function getEffectiveBinding(entityId) {
    const localBinding = extensionSettings.bindings[entityId] || {};
    const cardBinding = getCardBinding(entityId);

    // 优先级1：本地启用了绑定 + 勾选了存储于角色卡 + 角色卡有数据
    if (localBinding.bindEnabled && localBinding.storeInCard && cardBinding) {
        // 如果角色卡数据与本地缓存不一致，同步更新本地缓存
        const needsSync = localBinding.themePreset !== cardBinding.themePreset ||
                          localBinding.bgFitting !== cardBinding.bgFitting;
        if (needsSync) {
            console.log(`[${EXTENSION_NAME}] ${entityId}: 优先级1 - 角色卡数据已更新，同步到本地`);
            extensionSettings.bindings[entityId] = {
                themePreset: cardBinding.themePreset || '',
                bgFitting: cardBinding.bgFitting || '',
                bindEnabled: true,
                storeInCard: true,
            };
            saveLocalSettings();
            setTimeout(() => tryBuildSettingsPanel(), 0);
        } else {
            console.log(`[${EXTENSION_NAME}] ${entityId}: 优先级1 - 使用角色卡数据`);
        }
        return cardBinding;
    }

    // 优先级2：本地未绑定，但角色卡有数据且 storeInCard=true → 自动同步到本地
    if (!localBinding.bindEnabled && cardBinding && cardBinding.storeInCard) {
        console.log(`[${EXTENSION_NAME}] ${entityId}: 优先级2 - 角色卡有数据，自动同步到本地`);
        extensionSettings.bindings[entityId] = {
            themePreset: cardBinding.themePreset || '',
            bgFitting: cardBinding.bgFitting || '',
            bindEnabled: true,
            storeInCard: true,
        };
        saveLocalSettings();
        // 数据同步后刷新面板
        tryBuildSettingsPanel();
        return cardBinding;
    }

    // 优先级3：本地启用了绑定，但未勾选存储于角色卡
    if (localBinding.bindEnabled) {
        console.log(`[${EXTENSION_NAME}] ${entityId}: 优先级3 - 使用本地数据`);
        return localBinding;
    }

    // 未绑定
    return null;
}

/**
 * 保存绑定配置
 * @param {string} entityId
 * @param {object} binding
 */
async function saveBinding(entityId, binding) {
    // 保存到本地
    extensionSettings.bindings[entityId] = binding;
    saveLocalSettings();

    // 如果勾选了存储于角色卡，调用 writeExtensionField 持久化到服务器
    if (binding.storeInCard && entityId.startsWith('char_')) {
        const avatar = entityId.replace('char_', '');
        const charIndex = characters.findIndex(c => c.avatar === avatar);
        if (charIndex !== -1) {
            try {
                await writeExtensionField(charIndex, EXTENSION_NAME, binding);
            } catch (e) {
                toastr.error(`保存到角色卡失败: ${getEntityDisplayName(entityId)}`, '主题角色绑定');
            }
        }
    }
}

// ========== 应用函数 ==========

/**
 * 应用主题预设
 * @param {string} themeName
 */
function applyThemePreset(themeName) {
    if (!themeName) return;

    const $themes = $('#themes');
    if (!$themes.length) {
        console.warn(`[${EXTENSION_NAME}] #themes 元素未找到，无法应用主题`);
        return;
    }

    const $option = $themes.find('option').filter(function () {
        return $(this).val() === themeName;
    });

    if (!$option.length) {
        toastr.warning(`绑定的主题预设 "${themeName}" 不存在，请重新绑定`, '主题角色绑定');
        return;
    }

    if ($themes.val() === themeName) return;

    $themes.val(themeName).trigger('change');
}

/**
 * 应用背景展开方式
 * @param {string} fitting
 */
function applyBackgroundFitting(fitting) {
    if (!fitting) return;

    const $fitting = $('#background_fitting');
    if (!$fitting.length) {
        console.warn(`[${EXTENSION_NAME}] #background_fitting 元素未找到，无法应用背景样式`);
        return;
    }

    if ($fitting.val() === fitting) return;
    $fitting.val(fitting).trigger('input');
}

/**
 * 应用绑定配置
 * @param {string} entityId
 */
function applyBinding(entityId) {
    if (isApplying) return;
    if (lastAppliedEntityId === entityId) return;

    const binding = getEffectiveBinding(entityId);
    if (!binding) return;

    isApplying = true;
    lastAppliedEntityId = entityId;

    try {
        if (binding.themePreset) {
            applyThemePreset(binding.themePreset);
        }

        if (binding.bgFitting) {
            applyBackgroundFitting(binding.bgFitting);
        }
    } catch (e) {
        console.error(`[${EXTENSION_NAME}] 应用绑定配置时出错:`, e);
    } finally {
        isApplying = false;
    }
}

// ========== 事件监听 ==========

/**
 * 聊天切换事件处理
 */
function onChatChanged() {
    if (!extensionSettings.enabled) {
        return;
    }

    const entityId = getCurrentEntityId();
    if (!entityId) {
        return;
    }

    // 防抖：清除之前的定时器
    if (applyTimeout) {
        clearTimeout(applyTimeout);
    }

    applyTimeout = setTimeout(() => {
        applyTimeout = null;
        applyBinding(entityId);
    }, 200);
}

// ========== UI构建 ==========

/**
 * 获取主题预设列表
 * @returns {string[]}
 */
function getThemePresets() {
    const $themes = $('#themes');
    if (!$themes.length) {
        return [];
    }

    const presets = [];
    $themes.find('option').each(function () {
        presets.push($(this).val());
    });
    return presets;
}

/**
 * 构建设置面板
 * @param {string[]} themePresets
 */
function buildSettingsPanel(themePresets) {
    const $container = $('#extensions_settings');
    if (!$container.length) {
        console.warn(`[${EXTENSION_NAME}] #extensions_settings 未找到`);
        return;
    }

    // 移除已存在的面板，并清理可能残留的 MutationObserver
    $(`#${EXTENSION_NAME}-settings`).remove();
    if (themeObserver) {
        themeObserver.disconnect();
        themeObserver = null;
    }

    // 构建HTML
    let html = `
        <div id="${EXTENSION_NAME}-settings" class="inline-drawer wide100p">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>主题角色绑定</b>
                <div class="fa-solid fa-circle-chevron-down inline-drawer-icon down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="tcb-header">
                    <label class="tcb-toggle">
                        <input type="checkbox" id="tcb-enabled" ${extensionSettings.enabled ? 'checked' : ''}>
                        <span>启用扩展</span>
                    </label>
                </div>
                <div class="tcb-table-container">
                    <table class="tcb-table">
                        <thead>
                            <tr>
                                <th>角色名</th>
                                <th>主题名称</th>
                                <th>背景样式</th>
                                <th>绑定</th>
                                <th>存储于角色卡</th>
                            </tr>
                        </thead>
                        <tbody>
    `;

    // 群聊行
    for (const group of groups) {
        const entityId = `group_${group.id}`;
        const binding = extensionSettings.bindings[entityId] || {};
        html += buildRow(entityId, group.name, binding, themePresets, true);
    }

    // 角色行
    for (const char of characters) {
        const entityId = `char_${char.avatar}`;
        const binding = extensionSettings.bindings[entityId] || {};
        const cardBinding = char.data?.extensions?.[EXTENSION_NAME];
        const hasCardData = !!cardBinding;
        html += buildRow(entityId, char.name, binding, themePresets, false, hasCardData);
    }

    html += `
                        </tbody>
                    </table>
                </div>
                <div class="tcb-footer">
                    <small>提示：勾选"存储于角色卡"后，数据将立即保存到服务器，随角色卡导入导出。群聊不支持此功能。</small>
                </div>
            </div>
        </div>
    `;

    $container.append(html);

    // 绑定面板事件
    bindPanelEvents();

    // 如果主题预设列表为空，启动监视器等待其出现
    if (!themePresets.length) {
        watchThemesDropdown();
    }
}

/**
 * 构建单行HTML
 * @param {string} entityId
 * @param {string} name
 * @param {object} binding
 * @param {string[]} themePresets
 * @param {boolean} isGroup
 * @param {boolean} [hasCardData=false]
 * @returns {string}
 */
function buildRow(entityId, name, binding, themePresets, isGroup, hasCardData = false) {
    const hasTheme = themePresets.includes(binding.themePreset);
    const missingThemeOption = binding.themePreset && !hasTheme
        ? `<option value="${escapeHtml(binding.themePreset)}" selected>[已丢失] ${escapeHtml(binding.themePreset)}</option>`
        : '';    
    const themeOptions = themePresets.map(p =>
        `<option value="${escapeHtml(p)}" ${binding.themePreset === p ? 'selected' : ''}>${escapeHtml(p)}</option>`
    ).join('');

    const fittingSelect = BG_FITTING_OPTIONS.map(o =>
        `<option value="${o.value}" ${binding.bgFitting === o.value ? 'selected' : ''}>${o.label}</option>`
    ).join('');

    const bindChecked = binding.bindEnabled ? 'checked' : '';
    const storeChecked = binding.storeInCard ? 'checked' : '';
    const storeDisabled = isGroup ? 'disabled' : '';
    const storeTitle = isGroup ? '群聊不支持此功能' : '启用则可随角色卡导入导出';
    const cardIndicator = hasCardData ? '<span class="tcb-card-indicator" title="角色卡中包含绑定数据">📦</span>' : '';

    return `
        <tr data-entity-id="${escapeHtml(entityId)}">
            <td class="tcb-name">${escapeHtml(name)} ${cardIndicator}</td>
            <td>
                <select class="tcb-theme-select text_pole" ${!binding.bindEnabled ? 'disabled' : ''}>
                    <option value="">（不绑定）</option>
                    ${missingThemeOption}
                    ${themeOptions}
                </select>
            </td>
            <td>
                <select class="tcb-fitting-select text_pole" ${!binding.bindEnabled ? 'disabled' : ''}>
                    <option value="">（不绑定）</option>
                    ${fittingSelect}
                </select>
            </td>
            <td class="tcb-center">
                <input type="checkbox" class="tcb-bind" ${bindChecked}>
            </td>
            <td class="tcb-center">
                <input type="checkbox" class="tcb-store" ${storeChecked} ${storeDisabled} title="${storeTitle}">
            </td>
        </tr>
    `;
}

/**
 * 绑定面板事件（事件委托）
 */
function bindPanelEvents() {
    const $panel = $(`#${EXTENSION_NAME}-settings`);
    if (!$panel.length) return;

    // 启用开关
    $panel.find('#tcb-enabled').on('change', function () {
        extensionSettings.enabled = $(this).prop('checked');
        saveLocalSettings();
    });

    // 绑定勾选框变化
    $panel.find('.tcb-table tbody').on('change', '.tcb-bind', function () {
        const $row = $(this).closest('tr');
        const entityId = $row.data('entity-id');
        const checked = $(this).prop('checked');

        $row.find('.tcb-theme-select, .tcb-fitting-select').prop('disabled', !checked);

        if (!checked) {
            $row.find('.tcb-theme-select').val('');
            $row.find('.tcb-fitting-select').val('');
        }

        saveRowBinding($row, entityId);
    });

    // 主题/背景样式/存储勾选框变化
    $panel.find('.tcb-table tbody').on('change', '.tcb-theme-select, .tcb-fitting-select, .tcb-store', function () {
        const $row = $(this).closest('tr');
        const entityId = $row.data('entity-id');
        saveRowBinding($row, entityId);
    });
}

/**
 * 保存单行绑定
 * @param {JQuery} $row
 * @param {string} entityId
 */
async function saveRowBinding($row, entityId) {
    const binding = {
        themePreset: $row.find('.tcb-theme-select').val() || '',
        bgFitting: $row.find('.tcb-fitting-select').val() || '',
        bindEnabled: $row.find('.tcb-bind').prop('checked'),
        storeInCard: $row.find('.tcb-store').prop('checked'),
    };

    await saveBinding(entityId, binding);

    // 如果勾选了存储于角色卡，提示用户
    if (binding.storeInCard && binding.bindEnabled && entityId.startsWith('char_')) {
        toastr.success('绑定数据已保存到角色卡', '主题角色绑定');
    }
}

/**
 * 监视主题下拉框出现，动态更新面板
 */
function watchThemesDropdown() {
    if (themeObserver) {
        themeObserver.disconnect();
    }

    themeObserver = new MutationObserver((mutations, obs) => {
        const $themes = $('#themes');
        if ($themes.length) {
            obs.disconnect();
            themeObserver = null;
            updateThemePresetsInPanel();
        }
    });

    themeObserver.observe(document.body, {
        childList: true,
        subtree: true,
    });

    // 30秒后停止监视，避免长期性能开销
    setTimeout(() => {
        if (themeObserver) {
            themeObserver.disconnect();
            themeObserver = null;
        }
    }, 30000);
}

/**
 * 更新面板中的主题预设下拉框
 */
function updateThemePresetsInPanel() {
    const themePresets = getThemePresets();
    if (!themePresets.length) return;

    const $panel = $(`#${EXTENSION_NAME}-settings`);
    if (!$panel.length) return;

    $panel.find('.tcb-theme-select').each(function () {
        const $select = $(this);
        const currentValue = $select.val();
        const isDisabled = $select.prop('disabled');

        $select.empty();
        $select.append('<option value="">（不绑定）</option>');

        for (const preset of themePresets) {
            $select.append(`<option value="${escapeHtml(preset)}">${escapeHtml(preset)}</option>`);
        }

        if (themePresets.includes(currentValue)) {
            $select.val(currentValue);
        }

        $select.prop('disabled', isDisabled);
    });

}

/**
 * 尝试构建设置面板
 */
function tryBuildSettingsPanel() {
    const $extensionsSettings = $('#extensions_settings');
    if (!$extensionsSettings.length) {
        setTimeout(tryBuildSettingsPanel, 500);
        return;
    }

    const themePresets = getThemePresets();
    buildSettingsPanel(themePresets);
}

// ========== 初始化 ==========

/**
 * 扩展初始化
 */
function initExtension() {
    // 加载本地设置
    extensionSettings = loadLocalSettings();

    // 注册事件监听
    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);

    // 构建UI（此时角色列表可能尚未加载，可能为空）
    tryBuildSettingsPanel();

    // 角色列表加载完成后，若面板为空则重新构建
    eventSource.once(event_types.CHARACTER_PAGE_LOADED, () => {
        const $panel = $(`#${EXTENSION_NAME}-settings`);
        const hasRows = $panel.length > 0 && $panel.find('.tcb-table tbody tr').length > 0;
        if (!hasRows) {
            tryBuildSettingsPanel();
        }
    });
}

// 启动入口
if (document.readyState === 'complete') {
    initExtension();
} else {
    window.addEventListener('load', initExtension);
}

// 同时监听 APP_READY 作为 fallback
eventSource.on(event_types.APP_READY, () => {
    if (!$(`#${EXTENSION_NAME}-settings`).length) {
        tryBuildSettingsPanel();
    }
});