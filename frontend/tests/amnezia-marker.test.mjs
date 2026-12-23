/**
 * Node-тесты чистых маркер-хелперов Amnezia Premium (парсинг/строительство
 * BEGIN/END-строк, блоки, `use:`, флаги). Запуск: node tests/amnezia-marker.test.mjs
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addProviderToUseList,
  amneziaFootprint,
  countryFlag,
  insertTopLevelBlock,
  markerBegin,
  markerBlocks,
  parseMarkerInfo,
  providerNameFromPath,
  replaceMarkerBlocks,
  stripMarkerBlocks,
  uniqueName,
  updateMarkerLine,
} from '../src/lib/amneziaMarker.ts'

const BEGIN = '# xkeen:amnezia-premium BEGIN vpn://stub-key-1234 country: DE end: 2027-01-15'
const END = '# xkeen:amnezia-premium END'

const CONFIG = [
  'mixed-port: 7890',
  'proxy-providers:',
  BEGIN,
  '  ap:',
  '    type: file',
  '    path: /opt/etc/mihomo/profiles/amnezia-premium.yaml',
  END,
  'proxy-groups:',
  '  - name: PROXY',
  '    type: selector',
  '    use:',
  '      - ap  # xkeen:amnezia-premium use',
  '    proxies:',
  '      - DIRECT',
  '',
].join('\n')

test('parseMarkerInfo: разбирает ключ, страну и дату', () => {
  assert.deepEqual(parseMarkerInfo(CONFIG), { key: 'vpn://stub-key-1234', country: 'DE', end: '2027-01-15' })
})

test('parseMarkerInfo: нет импорта → null; без страны/даты → null-поля', () => {
  assert.equal(parseMarkerInfo('mixed-port: 7890\n'), null)
  assert.deepEqual(parseMarkerInfo('# xkeen:amnezia-premium BEGIN vpn://k1'), { key: 'vpn://k1', country: null, end: null })
})

test('markerBegin: собирает строку с ключом, страной и датой', () => {
  assert.equal(markerBegin('vpn://k1', 'DE', '2027-01-15'), '# xkeen:amnezia-premium BEGIN vpn://k1 country: DE end: 2027-01-15')
  assert.equal(markerBegin('vpn://k1'), '# xkeen:amnezia-premium BEGIN vpn://k1')
  assert.equal(markerBegin('  vpn://k1  '), '# xkeen:amnezia-premium BEGIN vpn://k1')
})

test('updateMarkerLine: заменяет только BEGIN-строку, тело не трогает', () => {
  const out = updateMarkerLine(CONFIG, { key: 'vpn://k2', country: 'FI' })
  assert.match(out, /BEGIN vpn:\/\/k2 country: FI/)
  assert.ok(!out.includes('vpn://stub-key-1234'))
  assert.ok(out.includes('type: file'))
})

test('markerBlocks: находит блоки BEGIN/END', () => {
  const blocks = markerBlocks(CONFIG)
  assert.equal(blocks.length, 1)
  assert.ok(blocks[0].includes('type: file'))
  assert.equal(markerBlocks('mixed-port: 7890\n').length, 0)
})

test('replaceMarkerBlocks: заменяет блок провайдера, группу не трогает без аргумента', () => {
  const out = replaceMarkerBlocks(CONFIG, { provider: `${BEGIN}\n  ap2:\n    type: file\n    path: /x.yaml\n${END}` })
  assert.ok(out.includes('path: /x.yaml'))
  assert.ok(!out.includes('path: /opt/etc/mihomo/profiles/amnezia-premium.yaml'))
})

const GROUP_CONFIG = ['proxy-groups:', BEGIN, '  - name: PROXY', '    type: selector', '    proxies:', '      - ap', END, ''].join('\n')

test('replaceMarkerBlocks: заменяет блок группы (type: selector) по аргументу group', () => {
  const out = replaceMarkerBlocks(GROUP_CONFIG, {
    group: `${BEGIN}\n  - name: PROXY\n    type: selector\n    proxies:\n      - np\n${END}`,
  })
  assert.ok(out.includes('      - np'))
  assert.ok(!out.includes('      - ap'))
  // провайдерный блок при этом не тронут
  assert.ok(out.includes('type: selector'))
})

test('amneziaFootprint: считает wireguard-узлы и selector-группы', () => {
  const cfg = [
    BEGIN,
    '  - name: Amnezia Premium · Германия',
    '    type: wireguard',
    '    server: 89.125.45.153',
    END,
    BEGIN,
    '  - name: PROXY',
    '    type: selector',
    END,
    '',
  ].join('\n')
  const fp = amneziaFootprint(cfg)
  assert.equal(fp.present, true)
  assert.equal(fp.nodeCount, 1)
  assert.equal(fp.groupCount, 1)
  assert.equal(fp.providerPath, null)
})

test('stripMarkerBlocks: убирает опустевший заголовок use: после снятия помеченной строки', () => {
  const cfg = [
    'proxy-groups:',
    '  - name: PROXY',
    '    type: selector',
    '    use:',
    '      - ap  # xkeen:amnezia-premium use',
    '    proxies:',
    '      - DIRECT',
    '',
  ].join('\n')
  const out = stripMarkerBlocks(cfg)
  assert.ok(!out.includes('use:'))
  assert.ok(out.includes('- DIRECT'))
  assert.ok(out.includes('proxy-groups:'))
})

test('stripMarkerBlocks: убирает блоки и помеченные use:-строки', () => {
  const out = stripMarkerBlocks(CONFIG)
  assert.ok(!out.includes('xkeen:amnezia-premium'))
  assert.ok(out.includes('proxy-groups:'))
  assert.ok(out.includes('- DIRECT'))
})

test('stripMarkerBlocks: пустую секцию proxy-providers убирает целиком', () => {
  const out = stripMarkerBlocks(CONFIG)
  assert.ok(!out.includes('proxy-providers:'))
})

test('stripMarkerBlocks: ручная строка провайдера по имени удаляется, чужие остаются', () => {
  const cfg = CONFIG.replace('      - ap  # xkeen:amnezia-premium use', '      - ap\n      - other-prov')
  const out = stripMarkerBlocks(cfg, 'ap')
  assert.ok(!out.includes('- ap'))
  assert.ok(out.includes('- other-prov'))
})

test('stripMarkerBlocks: идемпотентен', () => {
  assert.equal(stripMarkerBlocks(stripMarkerBlocks(CONFIG)), stripMarkerBlocks(CONFIG))
})

test('addProviderToUseList: добавляет провайдер в PROXY с маркером', () => {
  const cfg = CONFIG.replace('      - ap  # xkeen:amnezia-premium use\n', '')
  const out = addProviderToUseList(cfg, 'ap')
  assert.ok(out.includes('      - ap  # xkeen:amnezia-premium use'))
})

test('addProviderToUseList: повторный вызов не дублирует строку', () => {
  const once = addProviderToUseList(CONFIG, 'ap')
  assert.equal(once, CONFIG) // уже помечена — менять нечего
})

test('addProviderToUseList: ручную строку помечает маркером, не добавляет вторую', () => {
  const cfg = CONFIG.replace('      - ap  # xkeen:amnezia-premium use', '      - ap')
  const out = addProviderToUseList(cfg, 'ap')
  assert.equal((out.match(/- ap/g) ?? []).length, 1)
  assert.ok(out.includes('# xkeen:amnezia-premium use'))
})

test('addProviderToUseList: без секции proxy-groups → null', () => {
  assert.equal(addProviderToUseList('mixed-port: 7890\n', 'ap'), null)
})

test('addProviderToUseList: создаёт use:, если в группе его нет', () => {
  const cfg = 'proxy-groups:\n  - name: PROXY\n    type: selector\n    proxies:\n      - DIRECT\n'
  const out = addProviderToUseList(cfg, 'ap')
  assert.ok(out.includes('    use:\n      - ap  # xkeen:amnezia-premium use'))
})

test('insertTopLevelBlock: вставляет в конец секции, перед следующим ключом', () => {
  const out = insertTopLevelBlock(CONFIG, 'proxy-providers', '  np:\n    type: file\n    path: /np.yaml', 'end')
  assert.ok(out.indexOf('np:') < out.indexOf('proxy-groups:'))
  assert.ok(out.indexOf('np:') > out.indexOf('proxy-providers:'))
})

test('insertTopLevelBlock: создаёт секцию, если её нет', () => {
  const out = insertTopLevelBlock('mixed-port: 7890\n', 'proxy-providers', '  np:\n    type: file', 'end')
  assert.ok(out.includes('proxy-providers:\n  np:\n    type: file'))
})

test('insertTopLevelBlock: position start — сразу после заголовка', () => {
  const out = insertTopLevelBlock(CONFIG, 'proxy-providers', '  np:\n    type: file', 'start')
  assert.ok(out.indexOf('np:') < out.indexOf(BEGIN))
})

test('insertTopLevelBlock: inline [] нормализуется в голый ключ и вставляется блок', () => {
  const out = insertTopLevelBlock('proxy-providers: []\n', 'proxy-providers', '  np:\n    type: file', 'end')
  assert.equal(out, 'proxy-providers:\n  np:\n    type: file\n')
})

test('amneziaFootprint: present, счётчики и путь провайдера', () => {
  assert.deepEqual(amneziaFootprint(CONFIG), {
    present: true,
    nodeCount: 0,
    groupCount: 0,
    providerPath: '/opt/etc/mihomo/profiles/amnezia-premium.yaml',
  })
  assert.equal(amneziaFootprint('mixed-port: 7890\n').present, false)
})

test('countryFlag: 2-буквенный код → эмодзи-флаг; прочее → пусто', () => {
  assert.equal(countryFlag('DE'), '🇩🇪')
  assert.equal(countryFlag('de'), '🇩🇪')
  assert.equal(countryFlag('US-East'), '🇺🇸')
  assert.equal(countryFlag(''), '')
  assert.equal(countryFlag('D'), '')
})

test('uniqueName: свободное имя как есть, занятое — с суффиксом _2, _3…', () => {
  assert.equal(uniqueName('node', new Set(['other'])), 'node')
  assert.equal(uniqueName('node', new Set(['node'])), 'node_2')
  assert.equal(uniqueName('node', new Set(['node', 'node_2'])), 'node_3')
})

test('providerNameFromPath: путь → имя провайдера, fallback при мусоре', () => {
  assert.equal(providerNameFromPath('/opt/etc/mihomo/profiles/amnezia-premium.yaml'), 'amnezia-premium')
  assert.equal(providerNameFromPath('/x/My Node!.yml'), 'My-Node')
  assert.equal(providerNameFromPath(''), 'amnezia-premium')
})
