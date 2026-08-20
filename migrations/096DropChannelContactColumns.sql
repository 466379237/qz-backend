-- ============================================================
-- 096 DropChannelContactColumns: 删除渠道商联系人/电话字段
-- 需求变更：渠道商不再维护联系人/联系电话
-- ============================================================

ALTER TABLE channels DROP COLUMN contact_person;
ALTER TABLE channels DROP COLUMN contact_phone;
