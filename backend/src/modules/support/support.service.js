'use strict';

const { createSupportTools } = require('./support.tools');
const { generateGroundedAnswerWithLlm } = require('./support.llm');

function buildDeterministicAnswer({ question, orderDetails, riderInfo, delayInfo }) {
  const q = String(question || '').toLowerCase();
  const parts = [];

  parts.push(
    `Your order ${orderDetails.order_id} is currently ${orderDetails.status} (payment status: ${orderDetails.payment_status}).`
  );

  const asksLocation = q.includes('where') || q.includes('location') || q.includes('track');
  const asksDelay = q.includes('late') || q.includes('delay') || q.includes('why') || q.includes('taking');
  const asksRider = q.includes('rider') || q.includes('assign') || q.includes('driver');
  const asksEta = q.includes('eta') || q.includes('time') || q.includes('arrive') || q.includes('long');

  if (asksRider || asksLocation) {
    if (riderInfo.rider_assigned) {
      if (riderInfo.location_available) {
        parts.push(
          `A rider is assigned (${riderInfo.rider_id}) and their latest recorded location is (${riderInfo.location.lat}, ${riderInfo.location.lng}).`
        );
      } else {
        parts.push(
          `A rider is assigned (${riderInfo.rider_id}), but live rider location coordinates are currently unavailable.`
        );
      }
    } else {
      parts.push('No rider has been assigned to your order yet.');
    }
  }

  if (asksEta || asksLocation) {
    if (riderInfo.eta && riderInfo.eta.available) {
      parts.push(
        `Estimated delivery time is approximately ${riderInfo.eta.eta_minutes} minute(s) (estimate only, not an exact arrival time).`
      );
    } else {
      parts.push('An estimated delivery time is currently unavailable.');
    }
  }

  if (asksDelay) {
    if (delayInfo.delayed) {
      const evidenceText = delayInfo.evidence.length > 0 ? ` Evidence: ${delayInfo.evidence.join(' ')}` : '';
      parts.push(`Delay classification: ${delayInfo.category}. ${delayInfo.reason}${evidenceText}`);
    } else {
      parts.push(`No delay evidence was found in current order records (classification: ${delayInfo.category}).`);
    }
  }

  // Ensure general questions still provide helpful assignment/ETA facts when available
  if (!asksLocation && !asksDelay && !asksRider && !asksEta) {
    if (riderInfo.rider_assigned) {
      parts.push(`Assigned rider: ${riderInfo.rider_id}.`);
    }
    if (riderInfo.eta && riderInfo.eta.available) {
      parts.push(`Estimated delivery time: approximately ${riderInfo.eta.eta_minutes} minute(s).`);
    }
  }

  return parts.join(' ');
}

function createSupportService({ pool, env, llmGenerator = generateGroundedAnswerWithLlm }) {
  const tools = createSupportTools({ pool });

  async function askSupport({ orderId, question, actor }) {
    // 1. Always retrieve authoritative order details first (enforces ownership + existence).
    const orderDetails = await tools.get_order_details(orderId, actor);

    // 2. Call remaining database-grounded tools in parallel.
    const [riderInfo, timeline, delayInfo] = await Promise.all([
      tools.get_rider_location(orderId, actor),
      tools.get_order_timeline(orderId, actor),
      tools.get_delay_reason(orderId, actor),
    ]);

    const toolsCalled = [
      'get_order_details',
      'get_rider_location',
      'get_order_timeline',
      'get_delay_reason',
    ];

    const toolOutputs = {
      get_order_details: orderDetails,
      get_rider_location: riderInfo,
      get_order_timeline: timeline,
      get_delay_reason: delayInfo,
    };

    // 3. Optional LLM phrasing strictly grounded in toolOutputs; deterministic fallback otherwise.
    const llmResult = await llmGenerator({
      question,
      toolOutputs,
      apiKey: env.LLM_API_KEY,
    });

    const answer = llmResult.usedLlm
      ? llmResult.answer
      : buildDeterministicAnswer({ question, orderDetails, riderInfo, delayInfo });

    return {
      order_id: orderDetails.order_id,
      answer,
      source: llmResult.usedLlm ? 'llm_tool_grounded' : 'deterministic_fallback',
      delay_classification: delayInfo,
      tools_called: toolsCalled,
      data: {
        order: orderDetails,
        rider_location: riderInfo.location,
        rider_location_available: riderInfo.location_available,
        eta: riderInfo.eta,
        timeline: timeline.events,
      },
    };
  }

  return { askSupport, tools };
}

module.exports = { createSupportService, buildDeterministicAnswer };
