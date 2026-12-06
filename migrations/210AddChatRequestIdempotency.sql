-- 迁移 210: 聊天请求幂等
-- 同一用户的非空 client_request_id 唯一；assistant 消息保持 NULL，不参与唯一约束。

ALTER TABLE `chat_messages`
  ADD COLUMN `client_request_id` VARCHAR(36) NULL DEFAULT NULL COMMENT '客户端请求幂等键' AFTER `uuid`;

CREATE UNIQUE INDEX `uk_chat_msg_user_request` ON `chat_messages` (`user_id`, `client_request_id`);
