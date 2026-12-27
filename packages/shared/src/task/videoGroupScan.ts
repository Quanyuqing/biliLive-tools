import path from "node:path";

import type { Dirent } from "node:fs";

import fse from "fs-extra";

import log from "../utils/log.js";

/**
 * 视频分组扫描
 *
 * 规则（DIY 4.4.0）：
 * - 录制文件命名：{前缀}_{年}年{月}月{日}日{时}点{分}分{秒}秒.扩展名
 * - 同一前缀的所有分段归为一组，不按日期拆分（合并来源目录为人工整理）
 * - 组内按录制时间升序；组名和输出文件日期取组内「最早文件」的日期（去前导零归一）
 * - 已合并成品（前缀_合并.扩展名 或 前缀_日期.扩展名）单独识别为成品组，排在最后且不混入普通组
 * - 合并固定使用 -c copy，不做时间戳跳变修复
 */

/** 参与扫描的视频扩展名 */
export const VIDEO_EXTENSIONS = [".ts", ".mp4", ".flv"];

/** 录制文件：前缀_2026年9月28日10点00分00秒.ts（严格包含时分秒） */
export const VIDEO_PATTERN = /^(.+)_(\d{4}年\d{1,2}月\d{1,2}日\d{1,2}点\d{1,2}分\d{1,2}秒)\.\w+$/u;

/** 成品文件：前缀_合并.ts，或 前缀_2026年9月28日.ts（日期后不跟时分秒） */
export const FINISHED_PATTERN = /^(.+?)_(?:合并|(?:\d{4}年\d{1,2}月\d{1,2}日(?!\d{1,2}点)))\.\w+$/u;

/** emoji 及变体选择符、零宽连接符 */
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu;

/** 输出目录默认排除名（避免把已合并成品再次扫入） */
export const DEFAULT_EXCLUDE_DIR_NAMES = ["merge"];

/** 日期字符串归一：去前导零，2026年09月07日 -> 2026年9月7日 */
export function normalizeDate(dateStr: string): string {
  return dateStr.replace(/年0(\d{1,2})月/g, "年$1月").replace(/月0(\d{1,2})日/g, "月$1日");
}

/** 解析录制时间字符串为毫秒时间戳，解析失败返回 0 */
export function parseVideoDate(dateStr: string): number {
  const m = dateStr.match(
    /(\d{4})年(\d{1,2})月(\d{1,2})日(\d{1,2})点(\d{1,2})分(\d{1,2})秒/,
  );
  if (!m) return 0;
  const time = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return Number.isFinite(time) ? time : 0;
}

/** 从分组名中解析日期部分（前缀_2026年9月28日），无日期返回 0 */
function parseGroupDate(groupName: string): number {
  const m = groupName.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
  if (!m) return 0;
  const time = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
  return Number.isFinite(time) ? time : 0;
}

export interface VideoGroupFile {
  /** 文件绝对路径 */
  path: string;
  /** 文件名（含扩展名） */
  name: string;
  /** 录制时间戳（毫秒），成品文件为 0 */
  timestamp: number;
}

export interface VideoGroup {
  /** 唯一标识：普通组按前缀，成品组按文件名主干 */
  id: string;
  /** 分组名，如 张三_2026年9月28日、张三_合并 */
  name: string;
  /** 净化后的输出文件名主干（剔除 emoji、非法字符替换），与合并输出一致 */
  outputName: string;
  /** 是否为已合并成品组 */
  isFinished: boolean;
  files: VideoGroupFile[];
  count: number;
  sizeBytes: number;
}

export interface ScanVideoGroupsOptions {
  /** 是否递归扫描子目录，默认 true */
  recursive?: boolean;
  /** 排除的目录：传入目录名或绝对路径均可 */
  excludeDirs?: string[];
}

/** 递归收集目录下的文件（跳过 excludeDirs 命中的目录名或路径） */
async function walkDir(
  dir: string,
  recursive: boolean,
  excludeDirs: string[],
  files: string[],
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fse.readdir(dir, { withFileTypes: true });
  } catch (error) {
    log.error("scanVideoGroups, read dir error", dir, error);
    return;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const excluded =
        excludeDirs.includes(entry.name) || excludeDirs.includes(path.resolve(fullPath));
      if (recursive && !excluded) {
        await walkDir(fullPath, recursive, excludeDirs, files);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    if (!VIDEO_EXTENSIONS.includes(path.extname(entry.name).toLowerCase())) continue;
    files.push(fullPath);
  }
}

/**
 * 扫描目录并按「前缀」全量分组
 * - 同前缀所有日期的分段合并为一组，组名取组内最早文件的日期
 * - 成品文件单独成组，不参与合并
 * @param inputDir 输入目录
 * @param options 扫描选项
 */
export async function scanVideoGroups(
  inputDir: string,
  options: ScanVideoGroupsOptions = {},
): Promise<VideoGroup[]> {
  const recursive = options.recursive ?? true;
  const excludeDirs = [...DEFAULT_EXCLUDE_DIR_NAMES, ...(options.excludeDirs ?? [])];

  if (!(await fse.pathExists(inputDir))) {
    throw new Error(`输入目录不存在: ${inputDir}`);
  }

  const files: string[] = [];
  await walkDir(path.resolve(inputDir), recursive, excludeDirs, files);

  interface TmpFile extends VideoGroupFile {
    /** 该文件文件名中的归一化日期（YYYY年M月D日） */
    dateText: string;
  }
  const activeMap = new Map<string, { prefix: string; files: TmpFile[] }>();
  const finishedMap = new Map<string, VideoGroupFile[]>();

  for (const filePath of files) {
    const fileName = path.basename(filePath);
    const videoMatch = fileName.match(VIDEO_PATTERN);
    if (videoMatch) {
      const prefix = videoMatch[1];
      const dateOnly = videoMatch[2].match(/\d{4}年\d{1,2}月\d{1,2}日/)![0];
      const entry: TmpFile = {
        path: filePath,
        name: fileName,
        timestamp: parseVideoDate(videoMatch[2]),
        dateText: normalizeDate(dateOnly),
      };
      let group = activeMap.get(prefix);
      if (!group) {
        group = { prefix, files: [] };
        activeMap.set(prefix, group);
      }
      group.files.push(entry);
      continue;
    }
    const finishedMatch = fileName.match(FINISHED_PATTERN);
    if (finishedMatch) {
      const stem = path.parse(fileName).name;
      const list = finishedMap.get(stem) ?? [];
      list.push({ path: filePath, name: fileName, timestamp: 0 });
      finishedMap.set(stem, list);
    }
    // 两种命名都不匹配的文件忽略
  }

  const groups: Array<{
    id: string;
    name: string;
    isFinished: boolean;
    files: VideoGroupFile[];
  }> = [];

  for (const { prefix, files: list } of activeMap.values()) {
    // 组内按录制时间升序（时间相同按文件名兜底）
    list.sort(
      (a, b) => a.timestamp - b.timestamp || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
    const earliest = list[0];
    // 组名日期取组内最早文件的日期
    const groupName = `${prefix}_${earliest.dateText}`;
    groups.push({
      id: `active:${prefix}`,
      name: groupName,
      isFinished: false,
      files: list.map(({ path: filePath, name, timestamp }) => ({
        path: filePath,
        name,
        timestamp,
      })),
    });
  }

  for (const [stem, list] of finishedMap.entries()) {
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    groups.push({
      id: `finished:${stem}`,
      name: stem,
      isFinished: true,
      files: list,
    });
  }

  // 组间排序：成品最后 -> 组名日期倒序 -> 前缀升序
  groups.sort((a, b) => {
    if (a.isFinished !== b.isFinished) return a.isFinished ? 1 : -1;
    const dateA = parseGroupDate(a.name);
    const dateB = parseGroupDate(b.name);
    if (dateA !== dateB) return dateB - dateA;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  // 补充统计信息并生成输出名
  return await Promise.all(
    groups.map(async (group) => {
      let sizeBytes = 0;
      for (const file of group.files) {
        try {
          const stat = await fse.stat(file.path);
          sizeBytes += stat.size;
        } catch (error) {
          log.error("scanVideoGroups, stat file error", file.path, error);
        }
      }
      return {
        id: group.id,
        name: group.name,
        outputName: buildOutputBase(group.name),
        isFinished: group.isFinished,
        files: group.files,
        count: group.files.length,
        sizeBytes,
      };
    }),
  );
}

/**
 * 生成分组合并的输出文件名主干
 * - 剔除 emoji，非法文件名字符替换为 _
 * - autoPrefix 自动补全角冒号「：」，如 萌妹精选 + 张三_2026年9月28日 -> 萌妹精选：张三_2026年9月28日
 * - 分组名中已包含前缀时不再重复添加
 * - 分组名中已存在「xxx：」前缀段（全角冒号）时同样视为已带前缀，不再补
 */
export function buildOutputBase(groupName: string, autoPrefix = ""): string {
  let base = groupName.replace(EMOJI_RE, "").replace(/[<>:"/\\|?*]/g, "_").trim();
  if (!base) {
    base = "未命名";
  }
  if (autoPrefix) {
    // 前缀同样净化：剔除 emoji、半角冒号转全角（半角冒号是非法文件名字符）、其余非法字符替换为 _
    let prefix = autoPrefix
      .replace(EMOJI_RE, "")
      .replace(/:/g, "：")
      .replace(/[<>"/\\|?*]/g, "_")
      .trim();
    if (!prefix.endsWith("：")) {
      prefix = `${prefix}：`;
    }
    // 已含前缀（含本次前缀主体，或名称中已存在「xxx：」前缀段）的不再额外添加
    const prefixBody = prefix.slice(0, -1);
    if (prefixBody && !base.includes(prefixBody) && !base.includes("：")) {
      base = `${prefix}${base}`;
    }
  }
  return base;
}
