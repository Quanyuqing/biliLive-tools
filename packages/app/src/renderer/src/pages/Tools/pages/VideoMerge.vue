<template>
  <div class="tool-workbench">
    <header class="page-header">
      <div>
        <h2>视频合并</h2>
        <p>
          按目录扫描：同一前缀的所有分段归为一组（跨日期也合并），以组内最早文件日期命名；成品文件单独显示
        </p>
      </div>
      <div class="header-actions">
        <n-button text type="primary" @click="router.push({ name: 'VideoMergeManual' })">
          手动合并（按文件列表）
        </n-button>
        <n-button text type="primary" @click="openQueue">查看任务队列</n-button>
      </div>
    </header>

    <n-card size="small" :bordered="true" class="config-card">
      <div class="dir-row">
        <span class="dir-label">输入目录</span>
        <n-input
          v-model:value="inputDir"
          placeholder="合并来源文件夹，文件名格式：前缀_2026年9月28日10点00分00秒.ts"
          clearable
        />
        <n-button size="small" @click="pickInputDir">选择</n-button>
      </div>
      <div class="dir-row">
        <span class="dir-label">输出目录</span>
        <n-input v-model:value="outputDir" placeholder="默认保存到输入目录" clearable />
        <n-button size="small" @click="pickOutputDir">选择</n-button>
      </div>
      <div class="dir-row options-row">
        <span class="dir-label">补前缀</span>
        <n-input
          v-model:value="autoPrefix"
          placeholder="可选，如：萌妹精选 → 萌妹精选：张三_2026年12月27日.ts（名称已含前缀时不重复添加）"
          clearable
        />
        <n-checkbox v-model:checked="removeOrigin">合并成功后移除源文件</n-checkbox>
        <n-button type="primary" :loading="scanning" @click="scan">扫描文件</n-button>
      </div>
      <div class="hint-line">
        同前缀跨日期会合并为一组并使用最早文件日期命名（如 12月27日与12月28日 →
        12月27日）；多文件使用 -c copy 无损合并为 .ts，单文件分组直接移动并按合并名重命名（保留原扩展名）；不含时间戳跳变修复。
      </div>
    </n-card>

    <n-card size="small" :bordered="true">
      <template #header>
        <div class="table-header">
          <span>视频分组</span>
          <span class="summary-text">{{ summary }}</span>
        </div>
      </template>
      <template #header-extra>
        <div class="table-actions">
          <ButtonGroup
            v-if="groups.length > 0"
            :options="buttonGroupOptions"
            @click="handleTableAction"
          >
            分组操作
          </ButtonGroup>
          <n-button
            type="primary"
            :disabled="selectedGroups.length === 0"
            :loading="merging"
            @click="handleMerge"
          >
            立即合并(ctrl+enter)
          </n-button>
        </div>
      </template>

      <n-data-table
        :columns="columns"
        :data="groups"
        :row-key="(row: VideoGroup) => row.id"
        :checked-row-keys="checkedRowIds"
        :pagination="false"
        :max-height="520"
        size="small"
        @update:checked-row-keys="handleCheckedChange"
      />
      <div v-if="groups.length === 0" class="empty-tip">
        尚未扫描，请先选择输入目录后点击「扫描文件」
      </div>
    </n-card>
  </div>
</template>

<script setup lang="ts">
import { NButton, NTag, useDialog } from "naive-ui";
import hotkeys from "hotkeys-js";
import { useRouter } from "vue-router";

import ButtonGroup from "@renderer/components/ButtonGroup.vue";
import { taskApi } from "@renderer/apis";
import type { VideoGroup } from "@renderer/apis/task";
import { showDirectoryDialog } from "@renderer/utils/fileSystem";
import { useConfirm } from "@renderer/hooks";

defineOptions({
  name: "VideoMerge",
});

const notice = useNotice();
const confirm = useConfirm();
const dialog = useDialog();
const router = useRouter();

const inputDir = ref("");
const outputDir = ref("");
const autoPrefix = ref("");
const removeOrigin = ref(false);
const scanning = ref(false);
const merging = ref(false);
const groups = ref<VideoGroup[]>([]);
const checkedRowIds = ref<string[]>([]);

const buttonGroupOptions = computed(() => [
  { key: "selectAll", label: "全选" },
  { key: "deselectAll", label: "取消全选" },
]);

const selectableGroups = computed(() => groups.value.filter((g) => !g.isFinished));

const selectedGroups = computed(() =>
  selectableGroups.value.filter((g) => checkedRowIds.value.includes(g.id)),
);

const summary = computed(() => {
  if (groups.value.length === 0) return "";
  const totalFiles = groups.value.reduce((acc, g) => acc + g.count, 0);
  return `${groups.value.length} 个分组 / ${totalFiles} 个文件，已选 ${selectedGroups.value.length} 组`;
});

const formatSize = (bytes: number): string => {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
};

/** 净化分组名（与后端 buildOutputBase 的基础净化一致，用于界面预览） */
const sanitizeBase = (value: string): string => {
  const emojiRe =
    /[\u{1F000}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu;
  const base = value
    .replace(emojiRe, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .trim();
  return base || "未命名";
};

/** 分组显示名：以合并后的文件名为准（含补前缀预览，与后端 buildOutputBase 逻辑一致） */
const outputDisplayName = (row: VideoGroup): string => {
  const base = row.isFinished ? sanitizeBase(row.name) : row.outputName;
  const prefixRaw = autoPrefix.value.trim();
  if (!prefixRaw) return base;
  let prefix = prefixRaw
    .replace(/[\u{1F000}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu, "")
    .replace(/:/g, "：")
    .replace(/[<>"/\\|?*]/g, "_")
    .trim();
  if (!prefix.endsWith("：")) prefix = `${prefix}：`;
  const prefixBody = prefix.slice(0, -1);
  if (prefixBody && (base.includes(prefixBody) || base.includes("："))) return base;
  return `${prefix}${base}`;
};

const columns = computed(() => [
  {
    type: "selection" as const,
    disabled: (row: VideoGroup) => row.isFinished,
  },
  {
    title: "合并后名称",
    key: "name",
    render(row: VideoGroup) {
      const displayName = outputDisplayName(row);
      const differs = displayName !== row.name;
      return h("div", { style: "display:flex;align-items:center;gap:6px;flex-wrap:wrap" }, [
        h(
          "span",
          {
            title: differs
              ? `组名：${row.name}（跨日期已归并，以最早文件日期命名）`
              : row.name,
          },
          displayName,
        ),
        row.isFinished
          ? h(
              NTag,
              { size: "small", type: "info", bordered: false },
              { default: () => "成品" },
            )
          : null,
        row.count === 1 && !row.isFinished
          ? h(
              NTag,
              { size: "small", type: "success", bordered: false },
              { default: () => "单文件·重命名" },
            )
          : null,
      ]);
    },
  },
  {
    title: "文件数",
    key: "count",
    width: 90,
    align: "center" as const,
  },
  {
    title: "总大小",
    key: "sizeBytes",
    width: 120,
    align: "right" as const,
    render(row: VideoGroup) {
      return formatSize(row.sizeBytes);
    },
  },
  {
    title: "操作",
    key: "actions",
    width: 90,
    render(row: VideoGroup) {
      return h(
        NButton,
        {
          size: "tiny",
          onClick: () => viewGroupFiles(row),
        },
        { default: () => "查看" },
      );
    },
  },
]);

const pickInputDir = async () => {
  const dir = await showDirectoryDialog({ defaultPath: inputDir.value || undefined });
  if (dir) {
    inputDir.value = dir;
    if (!outputDir.value) outputDir.value = dir;
  }
};

const pickOutputDir = async () => {
  const dir = await showDirectoryDialog({
    defaultPath: outputDir.value || inputDir.value || undefined,
  });
  if (dir) outputDir.value = dir;
};

const scan = async () => {
  if (!inputDir.value) {
    notice.error({ title: "请先选择输入目录", duration: 1000 });
    return;
  }
  scanning.value = true;
  checkedRowIds.value = [];
  try {
    const res = await taskApi.scanVideoGroups(inputDir.value, {
      recursive: true,
      excludeDirs: outputDir.value ? [outputDir.value] : [],
    });
    groups.value = res.groups;
    checkedRowIds.value = selectableGroups.value.map((g) => g.id);
    notice.success({ title: `扫描完成，共 ${res.groups.length} 个分组`, duration: 1000 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    notice.error({ title: message, duration: 3000 });
  } finally {
    scanning.value = false;
  }
};

const handleCheckedChange = (keys: Array<string | number>) => {
  checkedRowIds.value = keys as string[];
};

const handleTableAction = (key?: string | number) => {
  if (key === "selectAll") {
    checkedRowIds.value = selectableGroups.value.map((g) => g.id);
  } else if (key === "deselectAll") {
    checkedRowIds.value = [];
  }
};

const viewGroupFiles = (row: VideoGroup) => {
  const list = row.files.map((f) => `${f.name}\t${new Date(f.timestamp).toLocaleString()}`).join("\n");
  dialog.info({
    title: `分组：${row.name}（${row.count} 个文件，按录制时间升序）`,
    content: () => h("pre", { style: "white-space:pre-wrap;max-height:50vh;overflow:auto" }, list),
  });
};

const handleMerge = async () => {
  const selected = selectedGroups.value;
  if (selected.length === 0) {
    notice.error({ title: "请先勾选要合并的分组", duration: 1000 });
    return;
  }
  if (merging.value) return;

  // 合并前一致性检查（编码/分辨率/采样率），只提示不阻断；单文件分组跳过
  const problemLines: string[] = [];
  for (const group of selected) {
    if (group.count < 2) continue;
    try {
      const result = await taskApi.checkMergeVideos(group.files.map((f) => f.path));
      const issues = [...result.errors, ...result.warnings];
      if (issues.length > 0) {
        problemLines.push(`【${group.name}】${issues.join("；")}`);
      }
    } catch (error) {
      console.warn("checkMergeVideos failed", group.name, error);
    }
  }
  if (problemLines.length > 0) {
    const [status] = await confirm.warning({
      title: "部分分组参数不一致，合并很可能出现问题，是否继续？",
      content: problemLines.join("\n"),
    });
    if (!status) return;
  }

  const realOutputDir = outputDir.value || inputDir.value;
  merging.value = true;
  try {
    const res = await taskApi.mergeVideoGroups({
      groups: selected.map((g) => ({ name: g.name, files: g.files.map((f) => f.path) })),
      outputDir: realOutputDir,
      autoPrefix: autoPrefix.value.trim(),
      removeOrigin: removeOrigin.value,
    });
    const failed = res.results.filter((r) => r.error);
    const success = res.results.length - failed.length;
    if (success > 0) {
      notice.success({
        title: removeOrigin.value
          ? `已提交 ${success} 个任务（合并成功后源文件将进回收站）`
          : `已提交 ${success} 个任务，可在任务队列中查看进度`,
        duration: 2000,
      });
    }
    for (const item of failed) {
      notice.error({ title: `${item.name}：${item.error}`, duration: 3000 });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    notice.error({ title: message, duration: 3000 });
  } finally {
    merging.value = false;
  }
};

const openQueue = () => router.push({ name: "Queue" });

onActivated(() => {
  hotkeys("ctrl+enter", function () {
    handleMerge();
  });
});
onDeactivated(() => {
  hotkeys.unbind("ctrl+enter");
});
onUnmounted(() => {
  hotkeys.unbind("ctrl+enter");
});
</script>

<style scoped lang="less">
@import "./workbench.less";

.header-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.config-card {
  margin-bottom: 12px;
}

.dir-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;

  &:last-of-type {
    margin-bottom: 0;
  }
}

.dir-label {
  min-width: 64px;
  color: var(--text-secondary);
  font-size: 13px;
}

.options-row {
  .n-checkbox {
    margin-right: 4px;
  }
}

.hint-line {
  margin-top: 8px;
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.table-header {
  display: flex;
  align-items: center;
  gap: 10px;
}

.summary-text {
  font-size: 12px;
  color: var(--text-secondary);
}

.table-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.empty-tip {
  color: var(--text-secondary);
  text-align: center;
  padding: 26px 0;
}
</style>
