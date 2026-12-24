/** ПРОТОТИП: фабрикаты gateway (данные реального здорового fetch, обезличенные ключи).

 * Используются только при STUB_MODE в amneziaPremium.ts — сеть не трогаем,

 * пока аккаунт под защитой. Формат = ответы POST /api/amnezia-premium/{list,config}. */

export const STUB_LIST = {
  name: 'Amnezia Premium',
  end_date: '2026-12-23 20:56:59+00:00',
  via: 'https://gw-px-pr-19178-3w5hsuiikq-ey.a.run.app/',
  device_warning: null,
  countries: [
    {
      code: 'ee',
      l10n: 'ee',
      name: 'Эстония',
      protocols: ['awg', 'vless'],
      is_default: false,
    },
    {
      code: 'pt',
      l10n: 'pt',
      name: 'Португалия',
      protocols: ['awg', 'vless'],
      is_default: false,
    },
    {
      code: 'de',
      l10n: 'de',
      name: 'Германия',
      protocols: ['awg', 'vless'],
      is_default: true,
    },
    {
      code: 'nl',
      l10n: 'nl',
      name: 'Нидерланды',
      protocols: ['awg', 'vless'],
      is_default: false,
    },
    {
      code: 'fi',
      l10n: 'fi',
      name: 'Финляндия',
      protocols: ['awg', 'vless'],
      is_default: false,
    },
    {
      code: 'us-east',
      l10n: 'us',
      name: 'США Восток',
      protocols: ['awg', 'vless'],
      is_default: false,
    },
    {
      code: 'gl',
      l10n: 'gl',
      name: 'Гренландия [обход БС]',
      protocols: ['awg', 'vless'],
      is_default: false,
    },
  ],
} as const

export const STUB_CONFIGS: Record<string, string> = {
  ee: '[Interface]\nAddress = 100.114.0.174/32\nDNS = 100.64.0.1, 8.8.4.4\nPrivateKey = IOxGFXFQ0mvGVG0PA0CTTEzR2c7whfoW8YZ6+EggrXI=\nJc = 6\nJmin = 10\nJmax = 80\nS1 = 466\nS2 = 958\nS3 = 633\nS4 = 12\nH1 = 1\nH2 = 2\nH3 = 3\nH4 = 4\nHeaderProtectionKey = 0IyXBC4hmtC+ec4Z+gszmR/tCtAYycZ2430qkIg3tXs=\nRekeyAfterTime = 100-120\nRekeyTimeout = 3-8\nRejectAfterTime = 150-180\nKeepaliveTimeout = 7-13\nMaxHandshakeAttempts = 15-20\nContentPaddingAddition = 10-100\nI1 = <b 0x000100002112a442><r 12>\nI2 = <b 0x000300082112a442><r 12><b 0x0019000411000000>\n[Peer]\nPublicKey = rC+HOjANRQ8Gt/Kzv4iieqlJOWAVATdgebBmZUI/TyE=\nPresharedKey = CKstXHRbU7IeD6vGgTtNBjuGgQeJJ+tIx/Aux0XY9kE=\nAllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = 89.125.45.153:3374\nPersistentKeepalive = 25-35\n',
  pt: '[Interface]\nAddress = 100.114.0.174/32\nDNS = 100.64.0.1, 8.8.4.4\nPrivateKey = IOxGFXFQ0mvGVG0PA0CTTEzR2c7whfoW8YZ6+EggrXI=\nJc = 6\nJmin = 10\nJmax = 80\nS1 = 738\nS2 = 251\nS3 = 244\nS4 = 12\nH1 = 1\nH2 = 2\nH3 = 3\nH4 = 4\nHeaderProtectionKey = 0HmpCEiOrB+qh4b73m6uaIoYbPhx3562hoYXn+Hv1Vg=\nRekeyAfterTime = 100-120\nRekeyTimeout = 3-8\nRejectAfterTime = 150-180\nKeepaliveTimeout = 7-13\nMaxHandshakeAttempts = 15-20\nContentPaddingAddition = 10-100\nI1 = <b 0x000100002112a442><r 12>\nI2 = <b 0x000300082112a442><r 12><b 0x0019000411000000>\n[Peer]\nPublicKey = lHfwslPUrpWD9oyuuK3mygn+0vdm6j3Ve+nHrOwycBA=\nPresharedKey = CKstXHRbU7IeD6vGgTtNBjuGgQeJJ+tIx/Aux0XY9kE=\nAllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = 89.125.45.153:7742\nPersistentKeepalive = 25-35\n',
  de: '[Interface]\nAddress = 100.114.0.174/32\nDNS = 100.64.0.1, 8.8.4.4\nPrivateKey = IOxGFXFQ0mvGVG0PA0CTTEzR2c7whfoW8YZ6+EggrXI=\nJc = 5\nJmin = 10\nJmax = 80\nS1 = 964\nS2 = 230\nS3 = 914\nS4 = 12\nH1 = 1\nH2 = 2\nH3 = 3\nH4 = 4\nHeaderProtectionKey = cEqpZh9HwnOSNQVR0OsplMySohfOP2xpyQBhBRAD8mE=\nRekeyAfterTime = 100-120\nRekeyTimeout = 3-8\nRejectAfterTime = 150-180\nKeepaliveTimeout = 7-13\nMaxHandshakeAttempts = 15-20\nContentPaddingAddition = 10-100\nI1 = <b 0x000100002112a442><r 12>\nI2 = <b 0x000300082112a442><r 12><b 0x0019000411000000>\n[Peer]\nPublicKey = mKx6kJEJMyc8+s0qNkhrwosat295rBcaDVcpRhRBOlY=\nPresharedKey = CKstXHRbU7IeD6vGgTtNBjuGgQeJJ+tIx/Aux0XY9kE=\nAllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = 89.125.45.153:9594\nPersistentKeepalive = 25-35\n',
  nl: '[Interface]\nAddress = 100.114.0.174/32\nDNS = 100.64.0.1, 8.8.4.4\nPrivateKey = IOxGFXFQ0mvGVG0PA0CTTEzR2c7whfoW8YZ6+EggrXI=\nJc = 5\nJmin = 10\nJmax = 80\nS1 = 136\nS2 = 172\nS3 = 615\nS4 = 12\nH1 = 1\nH2 = 2\nH3 = 3\nH4 = 4\nHeaderProtectionKey = CADTd7gHY2KBOjfI90/BFlj9g6rSQl95cFyiN2oWjGo=\nRekeyAfterTime = 100-120\nRekeyTimeout = 3-8\nRejectAfterTime = 150-180\nKeepaliveTimeout = 7-13\nMaxHandshakeAttempts = 15-20\nContentPaddingAddition = 10-100\nI1 = <b 0x000100002112a442><r 12>\nI2 = <b 0x000300082112a442><r 12><b 0x0019000411000000>\n[Peer]\nPublicKey = U3DZwOLUYntVDrTMgdDqdw61GvdAX19K4cSnoNZ6vSo=\nPresharedKey = CKstXHRbU7IeD6vGgTtNBjuGgQeJJ+tIx/Aux0XY9kE=\nAllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = 89.125.45.153:5888\nPersistentKeepalive = 25-35\n',
  fi: '[Interface]\nAddress = 100.114.0.174/32\nDNS = 100.64.0.1, 8.8.4.4\nPrivateKey = IOxGFXFQ0mvGVG0PA0CTTEzR2c7whfoW8YZ6+EggrXI=\nJc = 7\nJmin = 10\nJmax = 80\nS1 = 215\nS2 = 644\nS3 = 469\nS4 = 12\nH1 = 1\nH2 = 2\nH3 = 3\nH4 = 4\nHeaderProtectionKey = CMIdLz4b9HLEIr/fvtc4Z0SbzBxVHTHrWYvuc5t+JHs=\nRekeyAfterTime = 100-120\nRekeyTimeout = 3-8\nRejectAfterTime = 150-180\nKeepaliveTimeout = 7-13\nMaxHandshakeAttempts = 15-20\nContentPaddingAddition = 10-100\nI1 = <b 0x000100002112a442><r 12>\nI2 = <b 0x000300082112a442><r 12><b 0x0019000411000000>\n[Peer]\nPublicKey = HK/XY1icaIzV2KsN70pfaGvogPDzD84ZHSWusP6cDkU=\nPresharedKey = CKstXHRbU7IeD6vGgTtNBjuGgQeJJ+tIx/Aux0XY9kE=\nAllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = 89.125.45.153:3821\nPersistentKeepalive = 25-35\n',
  'us-east':
    '[Interface]\nAddress = 100.114.0.174/32\nDNS = 100.64.0.1, 8.8.4.4\nPrivateKey = IOxGFXFQ0mvGVG0PA0CTTEzR2c7whfoW8YZ6+EggrXI=\nJc = 4\nJmin = 10\nJmax = 80\nS1 = 114\nS2 = 894\nS3 = 360\nS4 = 12\nH1 = 1\nH2 = 2\nH3 = 3\nH4 = 4\nHeaderProtectionKey = MPqgXIiwFefvVCr2fDxMu+dMAIHFBijtucevXur4z30=\nRekeyAfterTime = 100-120\nRekeyTimeout = 3-8\nRejectAfterTime = 150-180\nKeepaliveTimeout = 7-13\nMaxHandshakeAttempts = 15-20\nContentPaddingAddition = 10-100\nI1 = <b 0x000100002112a442><r 12>\nI2 = <b 0x000300082112a442><r 12><b 0x0019000411000000>\n[Peer]\nPublicKey = Shc83VvX1ZdoNf4Cg6+ruKKXFV9T3oBIIMQRWxmnX20=\nPresharedKey = CKstXHRbU7IeD6vGgTtNBjuGgQeJJ+tIx/Aux0XY9kE=\nAllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = 89.125.45.153:7157\nPersistentKeepalive = 25-35\n',
  gl: '[Interface]\nAddress = 100.114.0.174/32\nDNS = 100.64.0.1, 8.8.4.4\nPrivateKey = IOxGFXFQ0mvGVG0PA0CTTEzR2c7whfoW8YZ6+EggrXI=\nJc = 4\nJmin = 10\nJmax = 80\nS1 = 180\nS2 = 1164\nS3 = 530\nS4 = 12\nH1 = 1\nH2 = 2\nH3 = 3\nH4 = 4\nHeaderProtectionKey = +BGCQp1nWCeAXsoi0IaQUaRnesqzoykMBXgDXEGav2Q=\nRekeyAfterTime = 100-120\nRekeyTimeout = 3-8\nRejectAfterTime = 150-180\nKeepaliveTimeout = 7-13\nMaxHandshakeAttempts = 15-20\nContentPaddingAddition = 10-100\nI1 = <b 0xc800000001087e1cc8d735bf739108dc7d2ea74f9cc74400452c374b2858aaabf1109ec4ca2c79bb180c8cd8246097957a1a24790c0121a04ba0eef79198e0b41370ffe64e98c04d637f561ebd1b4216a0a430c760dfe313758f787c4fa3d2efc8b1ba24f629efd94b77a592947557c5d26ab50d33ec5f1c83a331b5298bf3b94a0cfd826b6d48a861e6f3de9d281c0a5e69f9d85484c970ba7511ed5d82b118027faf0a9b1e279b476057bcdf5ae563e034cbf125a6bd06ce0d0f765eeb6b3c50fed2a6e75f262ed77706e7870b4fdc2c1ffe0ddf94bb09bd736d38527b3e8f15c5339c4e6907461776bbcc976790691f315529ea4e8c8455c8b06b147823b96e7b6720ac23e5c255d43d7b167e55dc3389edbb66b1ed9492c27cae35b4355e99f3405e1303cd8f09ed08cc1fe2388878f2620b18b985bcd55cbe9298454310b6a92310be09ef58794d201162eb3fc70a8e0a98a02853105dca5c9ee789808cf4d0ef1882bd10ac33d6ab0d31dcfc4a445ec561c2540365417e1f9d7b6705757bfe6749fe0e05ff4842d3d7127c11d28fad3b0af722dde3a3dd761bc8d048ea88ab749ac9c558cbcc5465380bdbbe9ffcc8585e4d0b968fcdb3c649149ec295e98b4b4734352fd07c2fdfca1390d0067f25a6af51a000f33d4dd0f67ce1814b1c1f9fd81d011d0e009f2b5d94899a34dbaf13cf44fe8514c0d0ff71f4905632cfa060cae6470992b5f4834f5a12342a6bd6fd317215bf39438218c8e50767171660b9142582f9dd057677addbaa38bb491596197d07745830d16820acce754c2b1e65f1fbe753db1dd3817212d03e8a2d73c81cf15181f0800e0f1877736952f1f5550539cf6c9f5e26c9c9f2c8a66f2050e747459b544c9ebf1cff65a6b60f1c39df8ab4a6afe36ad1a88e6273a9731059a0273cf473f54646444260105597769ac9da18682d0dbe2bcc5f65d40aad34e3159cc288022eac226c9bf658cd16d27dcb6ecfdbbde0dbab410204f337035c5be26d7b9dd44faa597939211d779cdee0fa360fd1d0e112d7dd693a667af5300dbb950d9ecc3f58aa7c5d61d361e33ce88e54e07c174b28fb38b544374c93033c49ab0a7136cbb81c55004415d3908e83fc65c51667036f7280ef5cdff7b5cef89bf10f5e48d74dc243947028929fafdc4149abae3a8c0334a855ed02f22bf7e98dfefedbab43a883a02a83dc6a6e40f4f7ba396c7af2fc14a9d4fecb1621b05a5850c5cda096465103e60683049f25c181ecc891e66bea81f96e5e67cc4b891f61e99255f54959d3e667bf079826401a9f540c5e46440aeb97b9968375336f665adb51c4c1a7d841fb2a734bbdeec150e3b49a4ebbff9e927a1da01451cf31f4209ef9f5d89d19172c0fa5e8a54abb1b28b8ec06fbd7343cf87f867435a669620a884dde476a1f280bff3fffcb5a800421e7f64ddeb6aacd5cbbbccdffb20bb3920dad9fd66ae92fd459dc7af0a49c95261851c664dab81da4956afe733171f475c77e7256f1ba53ea1f0fdadd019d17d52912569ec845a354e8096a49d4c9a419e5b4055e11a5052adf2146e20a60231bfa62c391540c9f0f9e0b40a4bc5b3a719c6af26ff580527889540f53a50630842e54b6b968e245201707f1a5bdcaaf610e1927259af72d1a57f4f197af9dd938ad59af5cd8ec99d58e65f9ace084db2061049bf95838b4ffc8803751af21ea4f2c044da50b6c3fd1259a1ba01c928ad6776e4fbadbcba2f558db584b1e39fed7c71befdffa9b4d478beb2e6f2fe0d7549c0c4039d29bc0f758e184396d1b61f544618a847ec6c4cbe4b0680be3a5b8946d05f4e8faf60bd1569e61b6c3a9ae4ef49913fd988ed065db759575c3cbc73c2b6c14d9479728fd880d930dfe2a58e3fd442d>\n[Peer]\nPublicKey = n1JyPG+xURaNYNNAORzqETJAqKU8HCQ4ZWmf/uCyj1k=\nPresharedKey = CKstXHRbU7IeD6vGgTtNBjuGgQeJJ+tIx/Aux0XY9kE=\nAllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = 81.163.22.147:4620\nPersistentKeepalive = 25-35\n',
}

export const STUB_COUNTRY_META: Record<string, { name: string; l10n: string; host: string; port: number; protocols: string[] }> = {
  ee: { name: 'Эстония', l10n: 'ee', host: '89.125.45.153', port: 3374, protocols: ['awg', 'vless'] },
  pt: { name: 'Португалия', l10n: 'pt', host: '89.125.45.153', port: 7742, protocols: ['awg', 'vless'] },
  de: { name: 'Германия', l10n: 'de', host: '89.125.45.153', port: 9594, protocols: ['awg', 'vless'] },
  nl: { name: 'Нидерланды', l10n: 'nl', host: '89.125.45.153', port: 5888, protocols: ['awg', 'vless'] },
  fi: { name: 'Финляндия', l10n: 'fi', host: '89.125.45.153', port: 3821, protocols: ['awg', 'vless'] },
  'us-east': { name: 'США Восток', l10n: 'us', host: '89.125.45.153', port: 7157, protocols: ['awg', 'vless'] },
  gl: { name: 'Гренландия [обход БС]', l10n: 'gl', host: '81.163.22.147', port: 4620, protocols: ['awg', 'vless'] },
}
