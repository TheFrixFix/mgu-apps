# Not yet tested on the car

What the current versions do that hasn't been seen working on the car yet; each has passed its tests off the car.
On `next`, the test channel, this is the queue of car checks: a part version is promoted to stable (`main`) only once none of its lines is left.
On `main` it is empty but for lines from before that gate existed, for versions that were already on stable.
How a line gets on and off this list: [releasing.md](releasing.md), "The gates".

- Easy exit for the passenger's seat, its own seat switch stopping its move included (service 0.3.0, 0.3.1).
- The driver's seat switch stopping a move when pressed on the height, backrest or tilt axis (service 0.3.1).
- A memory 2 press dropping the remembered sitting position, as memory 1 does (service 0.3.1).
- The app's page showing "Out: unbuckle and buckle to return" (the service sends it, seen on the car) when nothing new will return the seat (service 0.3.4, app 0.3.2).
- "Not with rear passengers" set for each seat on its own (service 0.4.0).
- A front backrest folded while easy exit moves that seat stopping the move, in the exit (service 0.4.1) or a return (service 0.4.2).
- A move that ran out of time trying again only once its last request was answered (service 0.4.2).
- During a remote start: the driver's seat moving back when you unbuckle with the door open in P, and returning when you switch the car on (service 0.4.4).
- The page shown in the pane beside the main page's Driver seat, Passenger seat and Steering wheel rows (app 0.4.3).
- "Double volume steps": two volume steps per roller click (service 0.4.5, app 0.4.4).
- "Roller press mutes": a short press of the roller muting and unmuting like the volume knob's (service 0.4.7, app 0.4.5, roller hook 0.2.0).
- The lists greyed and closed while Automations is off (app 0.4.6).
- Easy exit moving the seat right after a fresh install, or after an update from a version that kept it in shadow mode, without a setting changed over SSH (service 0.4.8).
- Another driver's profile after the head unit slept: the exit on unbuckling waiting while the car moves the seat to that driver's place, or stopping if it had started (service 0.4.9; the change itself, cancelling a return, is seen on the car).
- The roller's volume steps unchanged in normal use, with the guard against a stray or repeated turn sending the volume to maximum (service 0.4.10).
- The roller guard's and the roller helper's lines kept in `/var/opt/automations/roller.log` across a sleep (service 0.4.11).
- A seat moved with its own switch (or the driver's memory 1 or 2) while it is in its exit position becoming ready where it was put, with no return, then moving back from there at the next exit; a touch that doesn't move it keeping it out (service 0.4.12).
- The seat switch (or a memory button) pressed during a return ending it where the seat is, with no further return (service 0.4.12).
- A front backrest folded during a return after the seat reached its place counting as a finished return; folded before, the seat staying out (service 0.4.12).
- The seat pages without "Return even if moved" (app 0.4.7).
