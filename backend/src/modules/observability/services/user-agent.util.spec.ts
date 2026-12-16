import { parseUserAgent } from './user-agent.util';

describe('parseUserAgent', () => {
  it('parses Android WebView + Chromium version + device model + MaiScoreHubAndroid version', () => {
    const ua =
      'Mozilla/5.0 (Linux; Android 16; CMS-AL20 Build/HUAWEICMS-AL20; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/114.0.5735.196 Mobile Safari/537.36 MaiScoreHubAndroid/0.3.3';

    expect(parseUserAgent(ua)).toEqual({
      browser: 'chrome',
      browserVersion: '114.0.5735.196',
      chromiumVersion: '114',
      os: 'android',
      osVersion: '16',
      deviceModel: 'CMS-AL20',
      isWebView: true,
      appClientVersion: 'MaiScoreHubAndroid/0.3.3',
      userAgent: ua,
    });
  });

  it('parses WeChat in-app browser with HarmonyOS Android model and Chromium version', () => {
    const ua =
      'Mozilla/5.0 (Linux; Android 12; PLR-AL30 Build/HUAWEIPLR-AL30; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/156.0.8078.79 Mobile Safari/537.36 MicroMessenger/8.0.80.3220(0x28005055)';

    expect(parseUserAgent(ua)).toMatchObject({
      browser: 'wechat',
      browserVersion: '8.0.80.3220',
      chromiumVersion: '156',
      os: 'android',
      osVersion: '12',
      deviceModel: 'PLR-AL30',
      isWebView: true,
    });
  });

  it('parses iOS Safari and desktop Windows Chrome', () => {
    const iosUa =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Mobile/15E148 Safari/604.1';
    expect(parseUserAgent(iosUa)).toMatchObject({
      browser: 'safari',
      browserVersion: '27.0.1',
      os: 'ios',
      osVersion: '18.7',
      deviceModel: 'iPhone',
      isWebView: false,
    });

    const winUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
    expect(parseUserAgent(winUa)).toMatchObject({
      browser: 'chrome',
      browserVersion: '159.0.0.0',
      chromiumVersion: '159',
      os: 'windows',
      osVersion: '10.0',
      isWebView: false,
    });
  });

  it('returns empty object for empty or missing user agent', () => {
    expect(parseUserAgent(undefined)).toEqual({});
    expect(parseUserAgent('')).toEqual({});
    expect(parseUserAgent('   ')).toEqual({});
  });
});
