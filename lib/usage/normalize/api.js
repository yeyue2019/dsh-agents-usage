// normalize/api.js —— 归一化统一出口。
// 窗口行、连坐、排序都只从这里出：纯函数、不取数、不引 DSH 核心包（failure 是唯一的外部依赖）。

import { createWindowApi } from "./shared.js";
import { failure } from "../../kernel/failure.js";

export const windowApi = createWindowApi({ failure });
