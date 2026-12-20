import type en from '../en/login.ts'
import type { Translation } from '../types.ts'

const zh: Translation<typeof en> = {
  'login.title': '登录 · Foxwarm',
  'login.signIn': '登录',
  'login.signInSpace': '登录你的空间',
  'login.accessToken': '访问令牌',
  'login.pasteToken': '粘贴你的令牌',
  'login.showToken': '显示令牌',
  'login.hideToken': '隐藏令牌',
  'login.hint': '使用安装程序给出的登录链接，或在运行 Foxwarm 的电脑上运行 {command}。',
  'login.saveTitle': '保存你的访问令牌',
  'login.saveHint': '复制此令牌并妥善保存。再次登录或在其他浏览器中登录时需要用到它。',
  'login.copyToken': '复制令牌',
  'login.continue': '继续',
  'login.noScript': '登录需要启用 JavaScript。',
  'login.enterToken': '请输入访问令牌。',
  'login.signingIn': '正在登录…',
  'login.signedIn': '已登录',
  'login.copied': '已复制',
  'login.setupUsed': '此开通令牌已被使用。请用已保存的访问令牌登录，或联系运营方获取新的开通令牌。',
  'login.setupExpired': '此开通令牌已过期。请联系运营方获取新的开通令牌。',
  'login.invalidToken': '令牌无效，请重试。',
  'login.signInFailed': '无法登录，请重试。',
  'login.timedOut': '连接超时，请重试。',
  'login.connectFailed': '无法连接，请重试。',
  'login.invalidLink': '登录链接无效。',
  'login.expired': '访问已失效，请重新登录。',
  'login.again': '重新登录',
  'login.continueGithub': '使用 GitHub 登录',
  'login.continueGoogle': '使用 Google 登录',
  'login.useToken': '使用令牌登录',
  'login.grantExpired': '本次登录已失效，请重试。',
}

export default zh
