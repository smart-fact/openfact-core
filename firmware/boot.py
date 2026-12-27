import os
import usb_cdc

if os.getenv("OPENFACT_PROFILE") == "order-check":
    usb_cdc.enable(console=True, data=True)
