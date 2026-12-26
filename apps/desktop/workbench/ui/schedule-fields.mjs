// 计划时间字段的校验与主进程同一份（automation-schedule.mjs 没有依赖，页面可以直接载入），供插件登记自动化模板时核对。
import { scheduleFields } from "../automation-schedule.mjs";

window.flowerScheduleFields = scheduleFields;
