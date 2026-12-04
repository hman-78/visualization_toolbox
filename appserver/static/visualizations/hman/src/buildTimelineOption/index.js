const SplunkVisualizationUtils = require('api/SplunkVisualizationUtils');
const echarts = require('echarts');
const lodashFind = require('lodash.find');
const { resolvePixelValue } = require('../timelineLayoutUtils');

// Opacity of the other categories' bars while a legend entry is hovered (an 80% reduction from full opacity)
const LEGEND_HOVER_DIMMED_OPACITY = 0.075;

let tmpLocaleOption = 'en-GB';
if (typeof window._i18n_locale !== 'undefined' && typeof window._i18n_locale.locale_name !== 'undefined') {
  tmpLocaleOption = window._i18n_locale.locale_name.replace('_', '-');
}

function resolveOptionalIntegerConfig(value, fallbackValue, propertyName, minimumValue) {
  if (value === undefined || value === null || value === '') {
    return fallbackValue;
  }

  const parsedValue = Number.parseInt(value, 10);
  if (Number.isInteger(parsedValue) && parsedValue >= minimumValue) {
    return parsedValue;
  }

  console.log(`Warning! The ${propertyName} property must be an integer greater than or equal to ${minimumValue}. The current value is not correct and was replaced with the default value.`);
  return fallbackValue;
}

function makeRenderItemForHour(bandHeight, processedData) {
  return function renderItemForHour(params, api) {

    // 1. Initialize the counter on the context object
    if (params.context.counter === undefined) {
      params.context.counter = 0;
    }

    // Use params.dataIndex to get the full data item
    const eventItemData = processedData[params.dataIndex];
    if (!eventItemData) {
      return;
    }

    // Get the event start and end timestamps in seconds
    let tmpEventDurationInSeconds = eventItemData.eventDurationInSeconds;
    // Get the corresponding yAxisIndexes from the matchedHourlyIntervals the event belongs to
    const yAxisIndexes = eventItemData.matchedHourlyIntervals;
    const tmpStartDate = new Date(eventItemData.value[0])
    const tmpEventStartMinute = new Intl.DateTimeFormat(tmpLocaleOption, {
      minute: "2-digit",
    }).format(tmpStartDate);
    let tmpEventStartPoint = tmpEventStartMinute * 60;
    let tmpMaximumInitialDrawingSpace = 3600 - (tmpEventStartMinute * 60);
    let yAxisDownIterator = 0;
    let rectangleDrawingsArray = [];
    while (tmpEventDurationInSeconds > 0) {
      // Get the start point for drawing the rectangles
      // Use api.coord to get the pixel coordinates for the rectangle.
      const pointStart = api.coord([tmpEventStartPoint, yAxisIndexes[yAxisDownIterator]]);
      const pointEnd = api.coord([tmpEventStartPoint + tmpMaximumInitialDrawingSpace, yAxisIndexes[yAxisDownIterator]]);
      const rectShape = {
        x: pointStart[0],
        y: pointStart[1] - bandHeight / 2,
        width: pointEnd[0] - pointStart[0],
        height: bandHeight,
      };
      const rectDrawing = {
        type: 'rect',
        shape: rectShape,
        style: api.style(),
        emphasis: { style: api.styleEmphasis() },
      };
      rectangleDrawingsArray.push(rectDrawing);
      tmpEventStartPoint = 0; // Start from zero on the next row
      tmpEventDurationInSeconds = tmpEventDurationInSeconds - tmpMaximumInitialDrawingSpace;
      tmpMaximumInitialDrawingSpace = tmpEventDurationInSeconds;
      if (tmpMaximumInitialDrawingSpace > 3600) {
        tmpMaximumInitialDrawingSpace = 3600; // Restrict the max nr of drawed seconds per line
      }
      yAxisDownIterator++
    }
    params.context.counter++;
    return {
      type: 'group',
      children: rectangleDrawingsArray,
    };
  };
}

function makeRenderItemLogic(bandHeight) {
  return function renderItemLogic(params, api) {
    var categoryIndex = api.value(2);
    var start = api.coord([api.value(0), categoryIndex]);
    var end = api.coord([api.value(1), categoryIndex]);
    var rectShape = echarts.graphic.clipRectByRect(
      {
        x: start[0],
        y: start[1] - bandHeight / 2,
        width: end[0] - start[0],
        height: bandHeight
      },
      {
        x: params.coordSys.x,
        y: params.coordSys.y,
        width: params.coordSys.width,
        height: params.coordSys.height
      }
    );
    return (
      rectShape && {
        type: 'rect',
        transition: ['shape'],
        shape: rectShape,
        // Preserve itemStyle.opacity, which the legend hover handlers update.
        style: api.style(),
        emphasis: { style: api.styleEmphasis() },
      }
    );
  };
}

const _buildTimelineOption = function (data, config, tmpChartInstance, tmpChart) {
  const currentTheme = SplunkVisualizationUtils.getCurrentTheme();
  const genericTextColor = currentTheme === 'dark' ? '#fff' : '#000';
  // Use Splunk's light-theme chart text color; inherit ECharts defaults in dark mode.
  const axisLabelDefaults = currentTheme === 'dark' ? {} : { color: 'rgba(0, 0, 0, 0.65)' };
  // Start creating the annotated computedOption object that will be passed to echart instance
  let computedOption = {};

  let configOption = config[this.getPropertyNamespaceInfo().propertyNamespace + "option"];
  let useSplunkCategoricalColors = (config[this.getPropertyNamespaceInfo().propertyNamespace + "timeline.useSplunkCategoricalColors"]
    ?? config[this.getPropertyNamespaceInfo().propertyNamespace + "timeline_useSplunkCategoricalColors"]) || 'false';
  let splitByHour = config[this.getPropertyNamespaceInfo().propertyNamespace + "timeline.splitByHour"]
    ?? config[this.getPropertyNamespaceInfo().propertyNamespace + "timeline_splitByHour"];
  let _private_bandHeight = config[this.getPropertyNamespaceInfo().propertyNamespace + "timeline.bandHeight"]
    ?? config[this.getPropertyNamespaceInfo().propertyNamespace + "timeline_bandHeight"];
  let _private_bandGap = config[this.getPropertyNamespaceInfo().propertyNamespace + "timeline.bandGap"]
    ?? config[this.getPropertyNamespaceInfo().propertyNamespace + "timeline_bandGap"];
  if (typeof splitByHour !== 'undefined' && splitByHour === 'true') {
    splitByHour = true;
  } else {
    splitByHour = false;
  }

  const optionFromXmlDashboard = this._parseOption(configOption);
  const _setCustomTokens = this._setCustomTokens;
  const _setSplunkMessages = this._setSplunkMessages;

  // Extract
  let computedDimensions = data.fields.map(tmpField => tmpField.name);
  const disabledCategories = new Set(); // Categories switched off by clicking their legend entry; their bars are not drawn
  let nrOfDataFieldsToBeCheckedFor = 4; // Minimum nr of fields required for this visualization to work in case the user is choosing to use splunk categorical colors
  let configColorDataIndexBinding;

  // Without a fill_color column there are no colors to read, so fall back to the splunk categorical colors
  if (data.fields.length < 5) {
    useSplunkCategoricalColors = 'true';
  }

  if (useSplunkCategoricalColors.toLowerCase() !== 'true') {
    nrOfDataFieldsToBeCheckedFor = 5; // Minimum nr of fields required for this visualization to work in case the user is choosing to use its own colors
    configColorDataIndexBinding = 4;
  }

  // Dynamic data field length check
  if (typeof data.fields === 'undefined' || data.fields.length < nrOfDataFieldsToBeCheckedFor) {
    throw `Error: This visualization needs at least ${nrOfDataFieldsToBeCheckedFor} different fields (start_time, end_time, internal_name, category, ${nrOfDataFieldsToBeCheckedFor === 5 ? 'fill_color' : ''})! Please check the query results!`
  }

  if(data.rows.length > 50000) {
    _setSplunkMessages("info", "The visualization displays only 50000 rows from the current search result!");
    data.rows = data.rows.slice(0, 50000); //keep only the first 50,000 items from data.rows
  }

  // Read start_time from data.fields[0]
  let configStartTimeDataIndexBinding = 0;

  // Read the end_time from data.fields[1]
  let configEndTimeDataIndexBinding = 1;

  // Read the series name from data.fields[2]
  let configSeriesDataIndexBinding = 2;

  // Read the legends name from data.fields[3]
  let configLegendsDataIndexBinding = 3;

  const hourIndexDataIndexBinding = splitByHour ? computedDimensions.indexOf('hour_index') : -1;

  // Before doing any processing ignore any rows that have any of the start_time, end_time, internal_name or category properties empty
  // The data.rows array contains sub-arrays, each with at least four elements (representing start_time, end_time, internal_name, and category)
  // For each sub-array (row), we use slice(0, 4) to consider only the first four elements.
  // The every() method ensures all four elements are not "", null, or undefined.
  let cleanDataRows = data.rows.filter(row =>
    row.slice(0, 4).every(value =>
      value !== "" && value !== null && value !== undefined
    )
  );

  let processedData = [];
  let processedLegends = [];
  let manuallyAddedLegends = [];
  let manuallySelectedLegends = {};
  let processedCategories = [];
  let xAxisDataMinValue = '';
  let xAxisDataMaxValue = '';
  let xAxisStartDates = [];
  let yAxisListedHours = [];
  let hourlyIntervals = [];

  if (useSplunkCategoricalColors.toLowerCase() === 'true') {
    // Get all unique categories from cleanDataRows
    const uniqueCategories = [...new Set(cleanDataRows.map(dataRow => dataRow[3]))];
    // Generate color palette based on number of unique categories
    const colorPalette = this._sharedFunctions.generateColorPalette(uniqueCategories.length);
    // Map categories to colors
    const categoryColors = uniqueCategories.reduce((acc, category, index) => {
      acc[category] = colorPalette[index];
      return acc;
    }, {});
    // Push the dynamicFillColor to every sub-array from cleanDataRows based on category
    const enhancedRowsWithColorPalette = cleanDataRows.map(dataRow => [
      ...dataRow,
      categoryColors[dataRow[3]] || "#999999" // Append color, use fallback if category not found
    ]);
    cleanDataRows = enhancedRowsWithColorPalette;
    computedDimensions.push('dynamicFillColor');
    // Overwrite configColorDataIndexBinding with the index of the dynamicFillColor property
    configColorDataIndexBinding = cleanDataRows[0].length - 1;
  } else {
    // Identify all categories with at least one empty or invalid value in the fill_color property.
    // Then, sets the value of fill_color to a color from splunk color palette for all rows belonging to the same category.
    // Invalid values would otherwise be drawn as black.

    // Step 1: Identify all categories that have at least one empty or invalid fill_color value
    const categoriesWithEmptyColorColumnValues = new Set();
    cleanDataRows.forEach((rowSubArray) => {
      if (!this._sharedFunctions.isColorCode(rowSubArray[configColorDataIndexBinding])) {
        categoriesWithEmptyColorColumnValues.add(rowSubArray[configLegendsDataIndexBinding]);
      }
    });
    if (categoriesWithEmptyColorColumnValues.size > 0) {
      console.log(`The fill_color field (5th field) is empty or not a valid color for categories: ${Array.from(categoriesWithEmptyColorColumnValues).join(', ')}. Using splunk categorical colors for them.`);
    }

    // Generate color palette based on number of unique categories with at least 1 empty color value
    const colorPalette = this._sharedFunctions.generateColorPalette(categoriesWithEmptyColorColumnValues.size);

    // Convert the keys to an array so we can find the index when adding the color from the colorPalette
    const tmpKeysArray = Array.from(categoriesWithEmptyColorColumnValues);

    // Step 2: Assign the splunk colors to all data rows where category is in categoriesWithEmptyColorColumnValues
    cleanDataRows.forEach((rowSubArray) => {
      if (categoriesWithEmptyColorColumnValues.has(rowSubArray[configLegendsDataIndexBinding])) {
        const matchedValue = rowSubArray[configLegendsDataIndexBinding];
        const indexInKeysToModify = tmpKeysArray.findIndex(key => key === matchedValue);
        rowSubArray[configColorDataIndexBinding] = colorPalette[indexInKeysToModify];
      }
    });
  }

  // Create the legends
  cleanDataRows.forEach((tmpRow) => {
    const tmpValue = tmpRow[configSeriesDataIndexBinding];
    const tmpLegendValue = tmpRow[configLegendsDataIndexBinding];
    const tmpColorValue = tmpRow[configColorDataIndexBinding];
    if (!processedCategories.includes(tmpValue)) {
      processedCategories.push(tmpValue);
    }
    if (!lodashFind(processedLegends, { 'name': tmpLegendValue })) {
      // processedLegends is used for adding the series line items to echart option.series array
      // the name and fillColor are mandatory
      processedLegends.push({
        type: "text",
        name: tmpLegendValue,
        fillColor: tmpColorValue,
      });

      manuallyAddedLegends.push({
        name: tmpLegendValue,
        icon: 'rect',
        textStyle: {
          color: genericTextColor,
          fontFamily: "Splunk Platform Sans",
        }
      });
      manuallySelectedLegends[tmpLegendValue] = true;
    }
  });

  // Sort categories as strings in alphabetical and ascending order
  processedCategories = processedCategories.sort().reverse();

  if (splitByHour) {
    // Check if search time boundraries are inside the search results
    if (typeof this.scopedVariables['timeRange'] === 'undefined' || this.scopedVariables['timeRange']['earliest'] === '' || this.scopedVariables['timeRange']['latest'] === '') {
      _setSplunkMessages("error", "The search results do not have time boundraries. Make sure you have earliest and latest splunk tokens.");
      throw "The search results do not have time boundraries. Make sure you have earliest and latest splunk tokens.";
    }

    let rawEventsStartTime = this.scopedVariables['timeRange']['earliest'];
    let rawEventsEndTime = this.scopedVariables['timeRange']['latest'];

    yAxisListedHours = this._sharedFunctions.getHourlyIntervals(rawEventsStartTime, rawEventsEndTime);
    if(yAxisListedHours.length > 25) {
      _setSplunkMessages("error", "The time range is too large. This visualization is adapted only for maximum 24 hourly intervals. The rest of the data has been trimmed. Try removing splitByHour parameter?");
    }
    let tmpIdCounter = 0;

    // Ensure we go from smaller to larger timestamp
    const oneHourInMs = 60 * 60 * 1000; // 3600000 milliseconds in an hour
    const minTime = Math.min(rawEventsStartTime, rawEventsEndTime);
    const maxTime = Math.max(rawEventsStartTime, rawEventsEndTime);
    // Round down to the nearest hour
    const minTimeRounded = Math.floor(minTime / oneHourInMs) * oneHourInMs;

    // Step through in hourly increments
    for (let t = minTimeRounded; t < maxTime; t += oneHourInMs) {
      const tmpDate = new Date(t);
      const startTimeString = new Intl.DateTimeFormat(tmpLocaleOption, {
        hour: '2-digit',
        minute: '2-digit',
      }).format(tmpDate);
      // Keep hourlyIntervals saved for drawing the rectangles in render item function
      hourlyIntervals.push({
        id: tmpIdCounter,
        start: t,
        startHour: startTimeString,
        end: Math.min(t + oneHourInMs, maxTime),
      });
      tmpIdCounter++
    }
  }

  // Create processedData, meaning the data array that belongs to first series object (the one with id "timelineData" )
  cleanDataRows.forEach((tmpRow) => {
    const tmpStartTime = tmpRow[configStartTimeDataIndexBinding]; //0
    const tmpEndTime = tmpRow[configEndTimeDataIndexBinding]; //1
    const tmpInternalName = tmpRow[configSeriesDataIndexBinding]; //2
    const tmpReason = tmpRow[configLegendsDataIndexBinding]; //3
    const tmpColor = tmpRow[configColorDataIndexBinding]; //4

    if (!this._sharedFunctions.isValidUnixTimestamp(tmpStartTime)) {
      throw "Error: First value from the data is not a valid unix timestamp! Please check the data!"
    }

    if (!this._sharedFunctions.isValidUnixTimestamp(tmpEndTime)) {
      throw "Error: Second value from the data is not a valid unix timestamp! Please check the data!"
    }

    const tmpDuration = tmpEndTime - tmpStartTime;
    const tmpProcessedInternalNameIdx = processedCategories.findIndex((internalCategoryName) => {
      let tmpResult = false;
      if (internalCategoryName == tmpInternalName) {
        tmpResult = true;
      }
      return tmpResult;
    });
    if (tmpProcessedInternalNameIdx < 0) {
      throw 'Error: The search result has malformed internal_name field mapping';
    }
    if (xAxisDataMinValue === '') {
      xAxisDataMinValue = tmpStartTime;
    } else {
      if (tmpStartTime < xAxisDataMinValue) {
        xAxisDataMinValue = tmpStartTime;
      }
    }
    if (xAxisDataMaxValue === '') {
      xAxisDataMaxValue = tmpEndTime;
    } else {
      if (tmpEndTime > xAxisDataMaxValue) {
        xAxisDataMaxValue = tmpEndTime;
      }
    }
    xAxisStartDates.push(tmpEndTime);
    let dynamicValue = tmpRow;
    dynamicValue[configStartTimeDataIndexBinding] = parseFloat(tmpStartTime * 1000);//start_time (javascript timestamp in miliseconds)
    dynamicValue[configEndTimeDataIndexBinding] = parseFloat(tmpEndTime * 1000);//end_time (javascript timestamp in miliseconds)
    if (hourIndexDataIndexBinding >= 0) {
      // ECharts treats strings as category labels, but hour_index identifies a numeric row.
      dynamicValue[hourIndexDataIndexBinding] = Number(dynamicValue[hourIndexDataIndexBinding]);
    }
    dynamicValue.push(tmpDuration); //duration
    dynamicValue.push(tmpProcessedInternalNameIdx); //legend index,
    dynamicValue.push(tmpStartTime); //unix_start_time (unix timestamp in seconds)
    dynamicValue.push(tmpEndTime); //unix_end_time (unix timestamp in seconds)
    let tmpMatchedHourlyIntervals = [];
    hourlyIntervals.forEach(interval => {
      if ((tmpEndTime * 1000) > interval.start && (tmpStartTime * 1000) < interval.end) {
        // Check if event overlaps interval
        tmpMatchedHourlyIntervals.push(interval.id);
      }
    });
    let customDataObj = {
      name: tmpReason,
      value: dynamicValue,
      itemStyle: {
        color: tmpColor,
      },
      eventDurationInSeconds: tmpDuration,
      matchedHourlyIntervals: tmpMatchedHourlyIntervals,
      utilityFunctions: {
        displayDate: this._sharedFunctions.extractDate,
        displayTime: this._sharedFunctions.extractTime,
        escapeHtml: this._sharedFunctions.escapeHtml,
      }
    };
    processedData.push(customDataObj);
  });

  computedDimensions.push('duration');
  computedDimensions.push('legend_index');
  computedDimensions.push('unix_start_time');
  computedDimensions.push('unix_end_time');

  if (optionFromXmlDashboard == null) {
    return null;
  }

  const bandHeight = resolveOptionalIntegerConfig(_private_bandHeight, 32, 'timeline_bandHeight', 1);
  const bandGap = resolveOptionalIntegerConfig(_private_bandGap, 8, 'timeline_bandGap', 0);

  // Ensure grid property overwrite
  const visualizationGridHeight = splitByHour ? ((bandHeight + bandGap) * yAxisListedHours.length) : ((bandHeight + bandGap) * processedCategories.length);
  if (!optionFromXmlDashboard.grid) {
    computedOption.grid = {
      left: 160,
      top: 80,
      bottom: 80,
      right: 20,
      height: visualizationGridHeight,
      containLabel: false,
    };
  } else {
    computedOption.grid = {
      ...optionFromXmlDashboard.grid,
      left: optionFromXmlDashboard.grid.left ?? 160,
      top: optionFromXmlDashboard.grid.top ?? 80,
      bottom: optionFromXmlDashboard.grid.bottom ?? 80,
      right: optionFromXmlDashboard.grid.right ?? 20,
      height: optionFromXmlDashboard.grid.height ?? visualizationGridHeight,
      containLabel: false,
    };
  }

  const gridTop = resolvePixelValue(computedOption.grid.top, 80);
  const gridBottom = resolvePixelValue(computedOption.grid.bottom, 80);
  const resolvedGridHeight = resolvePixelValue(computedOption.grid.height, visualizationGridHeight);

  // Ensure dataZoom property overwrite
  if (!splitByHour && optionFromXmlDashboard.dataZoom) {
    const dataZoomTopPosition = gridTop + resolvedGridHeight + 30; // position dataZoom below the grid and xAxis labels (top offset + grid height + ~30px for axis labels)
    const defaultSliderDataZoom = {
      type: 'slider',
      start: 0,
      end: 100,
      labelFormatter: function (value) {
        return new Date(value).toLocaleTimeString([tmpLocaleOption], { year: 'numeric', month: 'numeric', day: 'numeric', hour: "2-digit", minute: "2-digit" })
      },
      filterMode: 'none',
      top: dataZoomTopPosition,
    };
    // Normalize to array regardless of whether the user provided an object or array
    const userDataZoomArray = Array.isArray(optionFromXmlDashboard.dataZoom) ? optionFromXmlDashboard.dataZoom : [optionFromXmlDashboard.dataZoom];
    // For slider entries merge with defaults; for all entries enforce filterMode: 'none' to prevent event truncation
    computedOption.dataZoom = userDataZoomArray.map(userDataZoom => {
      if (userDataZoom.type === 'slider' || (!userDataZoom.type)) {
        return { ...defaultSliderDataZoom, ...userDataZoom, filterMode: 'none' };
      }
      if (userDataZoom.type === 'inside') {
        // An inside dataZoom shows the 'grab' cursor over every undrawn spot of the plot area, including the gaps
        // left by bars of a disabled category. Keep the normal cursor there, like over the bars; the dashboard can
        // still set cursorGrab, and dragging to pan still shows 'grabbing'.
        return { cursorGrab: 'default', ...userDataZoom, filterMode: 'none' };
      }
      return { ...userDataZoom, filterMode: 'none' };
    });
  }

  // Compute canvas height to fit all declared elements exactly.
  // When dataZoom is present, the bottommost element is the slider:
  //   its top = gridTop + resolvedGridHeight + 30 (axis label gap)
  //   eCharts default slider height = 30px; add 10px bottom margin
  // Without dataZoom, gridBottom already reserves space for axis labels below the grid.
  if (computedOption.dataZoom && computedOption.dataZoom.some(dz => dz.type === 'slider' || !dz.type)) {
    const sliderTop = gridTop + resolvedGridHeight + 30;
    const sliderHeight = computedOption.dataZoom.reduce((maxBottom, dz) => {
      if (dz.type === 'slider' || !dz.type) {
        const dzTop = resolvePixelValue(dz.top, sliderTop);
        const dzHeight = resolvePixelValue(dz.height, 30);
        return Math.max(maxBottom, dzTop + dzHeight);
      }
      return maxBottom;
    }, 0);
    tmpChart['visualizationHeight'] = sliderHeight + 10;
  } else {
    tmpChart['visualizationHeight'] = gridTop + resolvedGridHeight + gridBottom;
  }

  // Ensure xAxis property overwrite
  if (!optionFromXmlDashboard.xAxis && !splitByHour) {
    // Apply default setting for echart option.xAxis
    computedOption.xAxis = [
      {
        type: "time",
        boundaryGap: false,
        axisLabel: {
          color: genericTextColor,
          fontFamily: "Splunk Platform Sans",
          fontSize: 14,
          formatter: {
            year: '{yyyy}',
            month: '{MMM}',
            day: '{dayStyle|{d} {MMM}}',
            hour: '{HH}:{mm}',
            minute: '{HH}:{mm}',
          },
          rich: {
            yearStyle: {
              color: genericTextColor,
              fontWeight: 'bold'
            },
            monthStyle: {
              color: genericTextColor,
            },
            dayStyle: {
              fontWeight: 'bold',
              color: genericTextColor,
            }
          }
        }
      }
    ];
  } else if (!optionFromXmlDashboard.xAxis && splitByHour) {
    console.log('Configure the xAxis for the timeline by hour');
    computedOption.xAxis = {
      type: 'value',
      min: 0,
      max: 3600,
      interval: 600, // Force ticks at intervals of 600 seconds (10 minutes)
      axisTick: {
        interval: 0, // Show ticks at every interval (0, 600, 1200, 1800, 2400, 3000, 3600)
        alignWithLabel: true // Align ticks with labels
      },
      name: 'Time in an Hour (Minutes)',
      nameLocation: 'middle',
      nameGap: 25,
      axisLabel: {
        ...axisLabelDefaults,
        formatter: function (value) {
          const minutes = Math.floor(value / 60);
          return minutes < 10 ? `0${minutes}:00` : `${minutes}:00`;
        }
      }
    };
  }

  // Ensure yAxis property overwrite
  if (!optionFromXmlDashboard.yAxis) {
    // Apply default setting for echart option.yAxis
    computedOption.yAxis = {
      type: 'category',
      axisTick: {
        show: true,
        alignWithLabel: true
      },
      data: splitByHour ? yAxisListedHours : processedCategories
    };
  } else {
    // Using spread operator to insert data property inside computedOption.yAxis
    computedOption.yAxis = { ...optionFromXmlDashboard.yAxis, data: splitByHour ? yAxisListedHours : processedCategories };
  }
  computedOption.yAxis.axisLabel = {
    ...axisLabelDefaults,
    ...computedOption.yAxis.axisLabel,
  };

  //These 2 keys (computedOption.series and computedOption.legend) cannot be overwritten from dashboard source code
  computedOption.series = [{
    id: 'timelineData',
    type: 'custom',
    renderItem: splitByHour ? makeRenderItemForHour(bandHeight, processedData) : makeRenderItemLogic(bandHeight),
    encode: {
      x: [computedDimensions[configStartTimeDataIndexBinding], computedDimensions[configEndTimeDataIndexBinding]], //start_time, end_time
      y: computedDimensions[configLegendsDataIndexBinding], //category
    },
    selectedMode: 'series',
    dimensions: computedDimensions,
    data: processedData,
  }];

  if (optionFromXmlDashboard.series && optionFromXmlDashboard.series[0]) {
    // Update the first item (id: timelineData) of the series array with properties from optionFromXmlDashboard
    computedOption.series[0] = {
      ...computedOption.series[0], // Keep existing properties of computedOption.series[0]
      ...optionFromXmlDashboard.series[0] // Override with properties from optionFromXmlDashboard.series[0]
    };
  }

  // Bars of a category disabled through its legend entry are not drawn, whether the built-in renderItem or one from
  // the dashboard option is used. The data item stays in the series, so no other bar moves, and an undrawn bar gets no
  // tooltip, hover effect or drilldown.
  const renderTimelineItem = computedOption.series[0].renderItem;
  if (typeof renderTimelineItem === 'function') {
    computedOption.series[0].renderItem = function (params, api) {
      const dataItem = processedData[params.dataIndex];
      if (dataItem && disabledCategories.has(dataItem.name)) {
        return;
      }
      return renderTimelineItem.call(this, params, api);
    };
  }

  processedLegends.forEach((el) => {
    computedOption.series.push({
      type: 'line',
      name: el.name,
      itemStyle: {
        color: el.fillColor
      },
      data: [],
    });
  })

  computedOption.legend = {
    selected: manuallySelectedLegends,
    data: manuallyAddedLegends,
  };

  if (!optionFromXmlDashboard.legend) {
    computedOption.legend = {
      ...computedOption.legend
    }
  } else {
    // Merge properties from optionFromXmlDashboard.legend into computedOption.legend

    // List of properties to replace in each object of the computedOption.legend.data array.
    // You can add or remove property names here to control which properties get updated.
    // Consult this list regularly depending on the eCharts version
    const overrideableLegendProperties = [
      "icon",
      "itemStyle",
      "lineStyle",
      "inactiveColor",
      "inactiveBorderColor",
      "symbolRotate",
      "textStyle"
    ];

    // Apply the function to computedOption.legend.data using optionFromXmlDashboard.legend as the template
    this._sharedFunctions.replacePropertiesFromTemplate(computedOption.legend.data, optionFromXmlDashboard.legend, overrideableLegendProperties);

    computedOption.legend = {
      ...computedOption.legend,
      ...optionFromXmlDashboard.legend
    };

    if (!('top' in computedOption.legend) && !('bottom' in computedOption.legend)) {
      computedOption.legend.top = 0;
    }
  }

  // Focus style for one data item: focusCategory stays at full opacity and every other category is dimmed
  // (null = every category at full opacity). Disabled categories are skipped by renderItem, so their opacity is unused.
  function styleDataItem(item, focusCategory) {
    const opacity = focusCategory === null || item.name === focusCategory ? 1 : LEGEND_HOVER_DIMMED_OPACITY;
    return { ...item, itemStyle: { ...item.itemStyle, opacity } };
  }

  // Categories whose legend entry starts unselected (legend.selected from the dashboard option) start disabled
  Object.entries(computedOption.legend.selected || {}).forEach(([name, isSelected]) => {
    if (isSelected === false) {
      disabledCategories.add(name);
    }
  });

  // Hovering a legend entry and hovering a bar share one effect: the category stays at full opacity and every other
  // enabled category is dimmed. Every data item stays in place, so no bar moves.
  let displayedCategory = null; // Category currently shown at full opacity (null = every enabled category)
  function restyleSeriesData(focusCategory) {
    displayedCategory = focusCategory;
    const seriesData = tmpChartInstance.getOption().series[0].data;
    tmpChartInstance.setOption({
      series: [
        {
          id: 'timelineData',
          data: seriesData.map(item => styleDataItem(item, focusCategory))
        }
      ]
    }, {
      notMerge: false, // Merges only the data property of the first item from series array with the existing echart options
    });
  }
  function showCategoryAtFullOpacity(categoryName) {
    if (categoryName === displayedCategory) {
      return; // Already shown; skip restyling every data item
    }
    restyleSeriesData(categoryName);
  }

  let pendingBarMouseoutReset = null; // Timer that restores every category after the mouse leaves a bar

  // Hovering a legend entry previews its category. A disabled category has nothing to preview.
  tmpChartInstance.on('highlight', function (params) {
    clearTimeout(pendingBarMouseoutReset);
    if (disabledCategories.has(params.seriesName)) {
      return;
    }
    showCategoryAtFullOpacity(params.seriesName);
  });

  // Keep the normal cursor over every timeline bar, whatever its state (dimmed, hovered, re-enabled, ...).
  // zrender gives every drawn shape the pointer cursor and sets it at the start of each mousemove, before this
  // event fires, so resetting it here wins within the same move. Disabled bars are not drawn, so the cursor over
  // their gaps is already the normal one; the legend and toolbox keep their own cursor.
  tmpChartInstance.on('mousemove', { seriesId: 'timelineData' }, function () {
    tmpChartInstance.getZr().setCursorStyle('default');
  });

  // Hovering a bar previews its category the same way
  tmpChartInstance.on('mouseover', { seriesId: 'timelineData' }, function (params) {
    clearTimeout(pendingBarMouseoutReset);
    showCategoryAtFullOpacity(params.name);
  });

  // Leaving a bar shows every enabled category at full opacity again.
  // Deferred so that moving straight onto another bar (mouseout then mouseover in the same event) restyles at most once.
  tmpChartInstance.on('mouseout', { seriesId: 'timelineData' }, function () {
    clearTimeout(pendingBarMouseoutReset);
    pendingBarMouseoutReset = setTimeout(function () {
      if (!tmpChartInstance.isDisposed()) {
        showCategoryAtFullOpacity(null);
      }
    }, 0);
  });

  // Leaving a legend entry shows every enabled category at full opacity again
  tmpChartInstance.on('downplay', function () {
    showCategoryAtFullOpacity(null);
  });

  // Clicking a legend entry disables its category: its bars are no longer drawn and get no tooltip, hover effect or
  // drilldown, while every other bar stays where it is. Clicking the entry again enables the category.
  // ECharts greys out the entry itself; params.selected holds the state of every entry after the click.
  tmpChartInstance.on('legendselectchanged', function (params) {
    disabledCategories.clear();
    Object.entries(params.selected).forEach(([name, isSelected]) => {
      if (!isSelected) {
        disabledCategories.add(name);
      }
    });
    restyleSeriesData(null); // Always re-render: the disabled set changed even if the displayed category did not
  });

  // After clicking an ECharts custom visualisation rectangle (from timeline) the tokens will be populated, and Splunk will either run the linked search or navigate to another dashboard depending on the xml dashboard definition.
  tmpChartInstance.on('click', 'series', function (params) {
    const shlOptionTmp = tmpChartInstance.getOption();
    if (shlOptionTmp.legend[0].selected[params.name]) {
      _setCustomTokens(params, tmpChartInstance);
    }
  });



  // Overwrite the option keys with values from the xml dashboard
  for (var tmpOptionKey in optionFromXmlDashboard) {
    // Check if the tmpOptionKey is not 'yAxis' or 'series', 'legend' or 'grid' and if optionFromXmlDashboard has the tmpOptionKey
    if (tmpOptionKey !== 'yAxis' && tmpOptionKey !== 'series' && tmpOptionKey !== 'legend' && tmpOptionKey !== 'grid' && tmpOptionKey !== 'dataZoom' && Object.prototype.hasOwnProperty.call(optionFromXmlDashboard, tmpOptionKey)) {
      // Replace the value in option with the value from optionFromXmlDashboard
      computedOption[tmpOptionKey] = optionFromXmlDashboard[tmpOptionKey];
    }
  }
  console.log('Before returning the computed option...');
  return computedOption;
}

module.exports = _buildTimelineOption;
