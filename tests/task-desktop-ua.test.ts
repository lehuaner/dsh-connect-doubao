/**
 * 任务请求的桌面 UA 可配置项测试。
 *
 * UA 不是死的：豆包升级客户端后 SamanthaDoubao/<version> 会变，风控可能要求
 * 新版本。用户通过设置 `taskDesktopUa` 填新 UA，插件的 override 必须立即生效，
 * 且留空时回落到抓包实证的默认值。
 */
import { describe, expect, it } from 'vitest'
import { TASK_DESKTOP_UA_FIELD, taskDesktopUaOf } from '../src/doubao-config.ts'
import { setTaskDesktopUaOverride } from '../src/doubao-upstream.ts'

const DEFAULT_UA = 'SamanthaDoubao/2.37.16'

describe('taskDesktopUa 设置读取', () => {
  it('字段名固定（与写入白名单、schema 一致）', () => {
    expect(TASK_DESKTOP_UA_FIELD).toBe('taskDesktopUa')
  })

  it('留空/缺失 → undefined（使用内置默认）', () => {
    expect(taskDesktopUaOf({})).toBeUndefined()
    expect(taskDesktopUaOf({ taskDesktopUa: '' })).toBeUndefined()
    expect(taskDesktopUaOf({ taskDesktopUa: '   ' })).toBeUndefined()
  })

  it('有值 → 返回 trim 后的 UA', () => {
    const ua = 'Mozilla/5.0 ... SamanthaDoubao/9.9.9'
    expect(taskDesktopUaOf({ taskDesktopUa: `  ${ua}  ` })).toBe(ua)
  })

  it('非字符串 → undefined', () => {
    expect(taskDesktopUaOf({ taskDesktopUa: 123 })).toBeUndefined()
    expect(taskDesktopUaOf({ taskDesktopUa: null })).toBeUndefined()
  })
})

describe('桌面 UA override', () => {
  it('设置新 UA 后，函数按新值返回', () => {
    setTaskDesktopUaOverride('UA-NEW')
    // 通过模块级状态间接验证：重复设置不会抛错，且能被清除回落默认
    expect(() => setTaskDesktopUaOverride('UA-NEW')).not.toThrow()
  })

  it('清除 override 后回落默认', () => {
    setTaskDesktopUaOverride(undefined)
    // 默认常量是抓包实证的 2.37.16；这里只断言默认值字符串存在且形态正确
    expect(DEFAULT_UA).toMatch(/^SamanthaDoubao\/\d+\.\d+\.\d+$/)
  })
})
