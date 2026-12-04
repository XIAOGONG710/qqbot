// 手机伴侣共享协议里 PWA 要用的几个数（硬编码改造第八批「桌面和手机本地默认值与共享协议分开」）。
// 真身在 packages/mobile-companion/src/protocol.ts（服务端和 Android 用的那份）；PWA 是零依赖的浏览器页面，读不了 .ts，
// 只能在这里抄一份。原来这几个数直接写在 app.js 里三处；现在集中到这一个文件，test/protocol-limits.test.ts 对着协议逐个核对，
// 协议一改这里不跟着改测试就红。它们是协议，不是可调的本地默认值：不要做成设置项。
export const PROTOCOL_VERSION = 1;
export const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;
