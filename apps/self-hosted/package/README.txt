Amalgative Server
=================

Open-source collaboration server for Amalgative Redline Huddles, Plan Room, and
live markup rooms (Apache-2.0). Run it on one machine on your network; everyone
else connects Amalgative Redline to it. No license key or cloud account needed.

START IT

  Windows:  double-click start.cmd, or run it from a Command Prompt.
            Windows may ask twice: "Open File - Security Warning" (click Run) and
            the firewall (allow Private networks, so colleagues can connect).
  macOS:    open Terminal in this folder and run   ./start.sh
  Linux:    ./start.sh

  The first start creates server.env (your settings) and prints:
    - the address to enter in Redline's Start Huddle / Join Huddle dialog,
    - the admin console address,
    - the host code, which lets people create Huddles,
    - the admin token, ONCE. It is saved in server.env if you lose it.

  Stop it with Ctrl+C. Everything is kept in the data folder beside this file.

SETTINGS

  Edit server.env and restart. server.env.example documents every setting.

UPDATING

  Unzip the new version into a new folder, then move server.env and the data
  folder across from the old one.

LICENSE

  Apache License 2.0 — free to self-host with no license key and no expiry.
  Documentation: https://amalgative.com/software/server/
  Support: support@amalgative.com
