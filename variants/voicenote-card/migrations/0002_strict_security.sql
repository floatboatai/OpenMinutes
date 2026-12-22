-- 新增严格安全配对模式配置项（默认开启，禁止未启用硬件门禁的旧固件静默直连）

INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('strict_security', '1', datetime('now'));
