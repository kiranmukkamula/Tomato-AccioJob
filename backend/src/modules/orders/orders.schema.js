'use strict';

const { z } = require('zod');
const { ORDER_STATUS } = require('../../config/constants');

const orderIdParamSchema = z.object({
  id: z.string().uuid('Invalid order ID'),
});

const orderItemSchema = z.object({
  name: z.string().trim().min(1, 'Item name is required').max(120),
  quantity: z.number().int('Quantity must be an integer').min(1, 'Quantity must be at least 1').max(50),
  price: z.number().finite('Price must be a finite number').gt(0, 'Price must be greater than 0').max(100000),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid('Valid restaurant_id UUID is required'),
  items: z.array(orderItemSchema).min(1, 'At least one item is required').max(50),
  delivery_lat: z.number().finite().min(-90).max(90),
  delivery_lng: z.number().finite().min(-180).max(180),
});

const updateOrderStatusSchema = z.object({
  status: z.enum(Object.values(ORDER_STATUS)),
  note: z.string().trim().max(250).optional(),
});

module.exports = {
  orderIdParamSchema,
  orderItemSchema,
  createOrderSchema,
  updateOrderStatusSchema,
};
