# energycost.js
This JavaScript library visualizes electricity usage of a given day and
allows you to analyse when you used or produced how much energy and what
it cost you.

You can select a time span with your mouse and see details about it:

![screenshot with a receipt](./receipt.png)

Dynamic tariffs, where the energy cost varies throughout the day, is
also visualized (yellow is low price, red high):

![screenshot with dynamic pricing](./dyn.png)

Take a look at [the demos](./demos) to learn more.

## Usage
You need an HTML `div` element, within which the plot shall be
generated. It must be a positioned ancestor (not use the default CSS
"position: static") and should use CSS "touch-action: pan-y" for full
mobile support:

```javascript
import { createPlot } from "energycost.mjs";
// Retrieve data to plot...
createPlot(document.getElementById("myDiv"), data);
```

Give some tariff info to see costs in the plot:

```javascript
import { createPlot } from "energycost.mjs";
// Retrieve data to plot...
createPlot(document.getElementById("plot"), data,
	{ currency: "EUR", monthly: 16.90, consumption: 0.319 });
```

In the [the demos](./demos) you'll find working examples.
The full documentation can be found as JSDoc in the code:
[energycost.mjs](./energycost.mjs).

## License
```
Copyright (C) 2027  Richard Ulmer

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
```
