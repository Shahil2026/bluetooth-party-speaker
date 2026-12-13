# Bluetooth Party Speaker

Kai phone ko ek bada speaker banao — host room banata hai, dost link/code se
bina install kiye judte hain, aur gaana sabke phone par ek saath sync me bajta hai.

**Sach wali baat:** naam me Bluetooth hai, lekin asal me phone internet
(Wi-Fi / mobile data) aur room code se judte hain. Bluetooth ON karne ki
zaroorat nahi hai.

## Kaise chalta hai
- Static web app (GitHub Pages), koi apna server nahi.
- Realtime sync public MQTT-over-WSS broker se (fallback brokers ke saath).
- Host ke gaane: Demo Beat (test), YouTube link, direct audio link,
  ya host ki apni audio file (WebRTC se phone-se-phone, max 25 MB).
- Clock sync + scheduled start se sab phone ek hi pal par shuru hote hain;
  beech me drift correction bhi hota hai.

## Live
https://shahil2026.github.io/bluetooth-party-speaker/

Salman ke liye banaya gaya. Original code/design.
