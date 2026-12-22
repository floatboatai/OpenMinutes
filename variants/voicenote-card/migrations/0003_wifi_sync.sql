-- 新增 Wi-Fi 热点高速导出偏好开关（默认开启，大文件自动通过蓝牙协商卡片 Wi-Fi FTP 高速拉取）

INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('wifi_preferred', '1', datetime('now'));
