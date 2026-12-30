# Not yet tested on the car

What the current versions do that hasn't been seen working on the car yet; each has passed its tests off the car.
On `next`, the test channel, this is the queue of car checks: a part version is promoted to stable (`main`) only once none of its lines is left.
On `main` it is empty but for lines from before that gate existed, for versions that were already on stable.
How a line gets on and off this list: [releasing.md](releasing.md), "The gates".

- Easy exit for the passenger's seat, its own seat switch stopping its move included (service 0.3.0, 0.3.1).
- The driver's seat switch stopping a move when pressed on the height, backrest or tilt axis (service 0.3.1).
- A memory 2 press dropping the remembered sitting position, as memory 1 does (service 0.3.1).
- The driver's seat returning when its usual return was missed: at a switch-on after the head unit slept, at a switch-on with the door open, or at a buckle heard through unknown belt values (service 0.3.2).
- A change of driver profile while the seat is out cancelling its return (service 0.3.3).
- "Out: unbuckle and buckle to return" when nothing new will return the seat (service 0.3.4, app 0.3.2).
- "Not with rear passengers" and "Return even if moved" set for each seat on its own (service 0.4.0).
- A front backrest folded while easy exit moves that seat stopping the move, in the exit (service 0.4.1) or a return (service 0.4.2).
- A move that ran out of time trying again only once its last request was answered (service 0.4.2).
- A step of the head unit's clock no longer dropping easy exit's readings (service 0.4.3).
- During a remote start: the driver's seat moving back when you unbuckle with the door open in P, and returning when you switch the car on (service 0.4.4).
- The exit on unbuckling with the door open starting at once (service 0.4.6).
- A seat position of exactly 32768 no longer failing a move (service 0.4.6).
- The page shown in the pane beside the main page's Driver seat, Passenger seat and Steering wheel rows (app 0.4.3).
- "Roller steps": its page of nine opening from the Steering wheel page, and each entry turning roller clicks into volume steps as its help says (service 0.5.0, app 0.5.0).
- "Roller press mutes": a short press of the roller muting and unmuting like the volume knob's (service 0.4.7, app 0.4.5, roller hook 0.2.0).
- The lists greyed and closed while Automations is off (app 0.4.6).
- Easy exit moving the seat right after a fresh install, or after an update from a version that kept it in shadow mode, without a setting changed over SSH (service 0.4.8).
- Another driver's profile after the head unit slept: the exit on unbuckling waiting while the car moves the seat to that driver's place, or stopping if it had started (service 0.4.9).
- The roller's volume steps unchanged in normal use, with the guard against a stray or repeated turn sending the volume to maximum (service 0.4.10).
- The roller guard's and the roller helper's lines kept in `/var/opt/automations/roller.log` across a sleep (service 0.4.11).
