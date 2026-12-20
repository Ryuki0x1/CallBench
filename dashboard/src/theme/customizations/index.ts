import { chartsCustomizations } from "./charts";
import { dataDisplayCustomizations } from "./dataDisplay";
import { feedbackCustomizations } from "./feedback";
import { inputsCustomizations } from "./inputs";
import { navigationCustomizations } from "./navigation";
import { surfacesCustomizations } from "./surfaces";

export const componentsCustomizations = {
  ...inputsCustomizations,
  ...dataDisplayCustomizations,
  ...feedbackCustomizations,
  ...navigationCustomizations,
  ...surfacesCustomizations,
  ...chartsCustomizations,
};

export {
  chartsCustomizations,
  dataDisplayCustomizations,
  feedbackCustomizations,
  inputsCustomizations,
  navigationCustomizations,
  surfacesCustomizations,
};
