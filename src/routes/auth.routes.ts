import { Hono } from 'hono';
import { authController } from '../controllers/auth.controller.js';

/**
 * 认证路由（v1.1）
 * POST /api/auth/login — 登录（免JWT）
 * POST /api/auth/logout — 登出
 * GET /api/auth/profile — 获取当前用户信息
 */
export function registerAuthRoutes(app: Hono) {
  const auth = new Hono();

  // POST /api/auth/login - 登录（auth中间件白名单放行）
  auth.post('/login', (c) => authController.login(c));

  // POST /api/auth/logout - 登出
  auth.post('/logout', (c) => authController.logout(c));

  // GET /api/auth/profile - 获取用户信息
  auth.get('/profile', (c) => authController.getProfile(c));

  app.route('/api/v1/auth', auth);
}
