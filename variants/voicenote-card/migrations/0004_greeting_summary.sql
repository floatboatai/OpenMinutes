-- 新增打招呼场景识别与逐人表格结构字段（命中打招呼场景时展示「Floatboat AI智能总结」及逐人表格）

ALTER TABLE recordings ADD COLUMN is_greeting_scene INTEGER NOT NULL DEFAULT 0;
ALTER TABLE recordings ADD COLUMN greeting_entries_json TEXT;
