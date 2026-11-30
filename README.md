<div align="center">
  <img width="128" height="128" src="frontend/src/assets/favicon.png" alt="XKeen UI">

<h1>XKeen UI</h1>

<p>
  Легковесная панель управления сервисом <b>XKeen</b> для роутеров Keenetic/Netcraze
  <br>
    <a href="https://github.com/zxc-rv/XKeen-UI/wiki">Wiki (WIP)</a>
    ·
    <a href="https://github.com/zxc-rv/XKeen-UI/wiki/FAQ">FAQ</a>
</p>
  
![preview](preview.gif)

</div>
<br>  
  
## ✨ Особенности

- 🚀 Установка одной командой
- 📉 Низкое потребление ресурсов
- ⛔ Никаких зависимостей кроме XKeen
- ⚓️ Порт по умолчанию: 1000 (меняется в `/opt/etc/init.d/S99xkeen-ui`)
- 🎛️ Управление сервисом: `/opt/etc/init.d/S99xkeen-ui start|restart|stop|status`

&nbsp;

## ⚙️ Функционал

- 📊 Мониторинг и управление сервисом XKeen
- 📝 Редактирование JSON/YAML файлов с валидацией, шаблонами и автокомплитами
- 📜 Просмотр логов с автообновлением, фильтрацией и настройкой часового пояса
- 🔀 Переключение/установка/обновление ядер Xray и Mihomo
- 🔗 Генерация подключений из ссылок (также доступно [отдельно по ссылке](https://zxc-rv.github.io/XKeen-UI/Outbound_Generator/))
- 🩻 Сканирование dat и mrs файлов
- ⚔️ Clash API реализация для Mihomo
- 👁️ Визуализация роутинга и аутбаундов Xray с проверкой работоспособности и быстрым переключением

&nbsp;

## ⚡️ Быстрый старт (установка/обновление/удаление)

### Cтабильная/Latest версия

```SH
curl https://raw.githubusercontent.com/zxc-rv/XKeen-UI/main/setup.sh | sh
```

### Бета/Pre-release версия

```SH
curl https://raw.githubusercontent.com/zxc-rv/XKeen-UI/main/setup.sh | sh -s -- --force-prerelease
```

<br>

## 🌐 Доступ извне

Панель разработана для работы в локальной сети. В случае необходимости использовать панель за пределами локальной сети рекомендуется использовать VPN протоколы, такие как SSTP или Wireguard.
Также поддерживается работа с KeenDNS, для этого нужно в веб-конфигураторе создать саб-домен с протоколом HTTP и портом панели. Обязательно используйте авторизацию и другие меры безопасности!
> [!CAUTION]
> Открытие доступа к панели из интернета без должных мер безопасности может привести к взлому роутера или утечке данных.
> За данные последствия автор проекта ответственность не несет.
<br>
  
## 🪙 Понравился проект? Поддержи разработку

- [**Cloudtips**](https://pay.cloudtips.ru/p/24b4c4b6)

- Банковская карта: `2204 3203 4161 6409`
  
&nbsp;

## 🙏 Благодарности

- [**Skrill0/XKeen**](https://github.com/Skrill0/XKeen)  
- [**jameszeroX/XKeen**](https://github.com/jameszeroX/XKeen)  
- [**Anonym-tsk/nfqws-keenetic**](https://github.com/Anonym-tsk/nfqws-keenetic)
- [**Zephyruso/zashboard**](https://github.com/Zephyruso/zashboard)
