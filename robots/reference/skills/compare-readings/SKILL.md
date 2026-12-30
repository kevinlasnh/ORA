---
name: compare-readings
description: 比较两次时钟观测，确认时间间隔和标记变化。
---

用当前消息中的 observation_id 作为起点，调用 observation_capture 获得第二帧。需要复查时用 observation_read 读取原编号，不要把重新采集当作读取旧帧。以第二帧的 elapsed_ms 减去第一帧的 elapsed_ms，报告两帧编号、间隔和标记的变化。
