"""OpenFACT Core. Station code is only loaded for its selected profile."""
import os
import time

def terminal(profile):
    from panel import Panel
    from chainrgb import Chain
    from terminal import Orders, pixels, render
    carrier = os.getenv('OPENFACT_CARRIER') or 'breadboard'
    chain = Chain(carrier)
    panel = Panel()
    orders = None
    if profile == 'order-check':
        import usb_cdc
        port = usb_cdc.data
        if port is None:
            raise RuntimeError('Power cycle for Order Check USB data port')
        orders = Orders()
    else:
        import wifi

    active = False
    heartbeat = retry = refresh = 0
    drawn = shown = None
    target = None
    print('OpenFACT Core', profile, carrier)

    def service():
        nonlocal active, heartbeat, retry, drawn, target
        now = time.monotonic()
        if orders:
            if port.connected and port.in_waiting:
                orders.feed(port.read(min(128,port.in_waiting)) or b'', now)
            target = orders.poll(port.connected, now)
        else:
            network = 'WIFI ONLINE' if wifi.radio.connected else 'WIFI OFFLINE'
            target = (('OPENFACT CORE','DIAGNOSTICS',carrier.upper()+'  '+network,
                       'CHAIN OK' if active else 'CHECK CHAIN'), 'CORE')
        # Never show a green tick until its matching frame is on the panel.
        icon = target[1]
        if icon == 'READY' and target != shown:
            icon = 'CHECKING'
        if now < retry:
            return
        try:
            if not active:
                chain.start()
                active = True
                if not orders:
                    target = (target[0][:3] + ("CHAIN OK",), "CORE")
                drawn = None
                heartbeat = now + 2
            if now >= heartbeat:
                chain.ask(0xfd, b'', 255)
                heartbeat = now + 2
            if drawn != icon:
                chain.draw(pixels(icon))
                drawn = icon
        except OSError as error:
            print('Check Chain:',error)
            active = False
            retry = now + 4

    while True:
        service()
        now = time.monotonic()
        if now >= refresh:
            if target != shown:
                frame = target
                panel.show(render(frame[0]), service)
                shown = frame
                print(*frame[0])
                changed = time.monotonic()
                refresh = changed + 1.5
            elif panel.count and now - changed >= 25:
                panel.sleep()
                refresh = now + 2
        time.sleep(.01)

profile = os.getenv('OPENFACT_PROFILE') or 'diagnostics'
if profile == 'clipboard-dock':
    from clipboard import main
    main()
elif profile in ('diagnostics','order-check'):
    terminal(profile)
else:
    raise ValueError('Unknown OPENFACT_PROFILE')
